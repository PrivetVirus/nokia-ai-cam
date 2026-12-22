/* AI Camera for Nokia 6300 4G (KaiOS 2.5.4 / Gecko 48)
 * Strict ES5 syntax for maximum compatibility with Gecko 48.
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'nokia_ai_cam_config_v1';
  var HISTORY_KEY = 'nokia_ai_cam_history_v1';
  var MAX_HISTORY = 5;

  var DEFAULT_PROMPT =
    'Реши все задания на фото на русском, строго без вступлений и пересказа условия. ' +
    'Для простых задач и тестов пиши по ОДНОЙ короткой строке на задание в формате «номер. буква) ответ» (например «1. а) 60»). ' +
    'Если правильного ответа нет среди вариантов и есть вариант «свой ответ», напиши его и верный результат. ' +
    'Если задача одна и сложная: первой строкой сразу напиши итоговый ответ, ниже кратко и понятно распиши шаги.';

  var DEFAULT_CONFIG = {
    configVersion: 7,
    mode: 'openai',          // 'demo' | 'webhook' | 'openai' | 'gemini'
    url: 'https://polza.ai/api/v1/chat/completions',
    apiKey: '',
    model: 'google/gemini-3.8-flash',
    thinking: false,         // true = Z.ai thinking mode (slower, 75s timeout)
    previewRotation: 270,    // CSS rotation for live viewfinder
    rotation: 0,             // EXIF/JPEG rotation for takePicture (0 gives 480x640 upright portrait)
    quality: 0.92,
    flash: 'off',            // 'off' | 'torch' | 'auto'
    prompt: DEFAULT_PROMPT,
    timeoutMs: 45000
  };

  var ZOOM_STEPS = [1, 1.3, 1.6, 2, 2.5, 3, 4];
  var MAX_BATCH = 4;

  var MODE_LABELS = {
    demo: 'Demo (локально)',
    webhook: 'Webhook / свой сервер',
    openai: 'OpenAI-совм. API',
    gemini: 'Gemini API'
  };

  var MODE_BADGES = {
    demo: 'DEMO',
    webhook: 'HOOK',
    openai: 'API',
    gemini: 'GEM'
  };

  var MODE_ORDER = ['demo', 'webhook', 'openai', 'gemini'];
  var ROTATION_ORDER = [0, 90, 180, 270];
  var QUALITY_ORDER = [0.65, 0.8, 0.92];
  var FLASH_ORDER = ['off', 'torch', 'auto'];

  var state = {
    config: cloneObj(DEFAULT_CONFIG),
    screen: 'camera',        // 'camera' | 'result' | 'settings'
    cameraType: null,        // 'moz' | 'gum' | null
    cameraControl: null,
    mediaStream: null,
    zoomIndex: 0,
    cameraBusy: false,
    cameraStarting: false,
    requestBusy: false,
    activeXhr: null,
    retryTimer: null,
    pendingPhotos: [],       // queued photos for multi-frame send (up to MAX_BATCH)
    lastPhotos: null,        // array of photos from last send
    lastObjectUrl: null,
    history: [],             // [{ text, status, info, presetLabel, dataUrl, createdAt }]
    historyIndex: -1,
    toastTimer: null,
    settingsDraft: null,
    settingsIndex: 0,
    editingField: null
  };

  var el = {};

  function cloneObj(src) {
    var out = {};
    var k;
    for (k in src) {
      if (Object.prototype.hasOwnProperty.call(src, k)) {
        out[k] = src[k];
      }
    }
    return out;
  }

  function mergeConfig(base, extra) {
    var out = cloneObj(base);
    var k;
    if (!extra || typeof extra !== 'object') {
      return out;
    }
    for (k in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, k) && extra[k] !== undefined && extra[k] !== null) {
        out[k] = extra[k];
      }
    }
    return out;
  }

  function createXhr() {
    try {
      return new XMLHttpRequest({ mozSystem: true });
    } catch (e) {
      return new XMLHttpRequest();
    }
  }

  function cacheElements() {
    el.presetBadge = document.getElementById('preset-badge');
    el.zoomBadge = document.getElementById('zoom-badge');
    el.batchBadge = document.getElementById('batch-badge');
    el.flashBadge = document.getElementById('flash-badge');
    el.modeBadge = document.getElementById('mode-badge');

    el.screenCamera = document.getElementById('screen-camera');
    el.screenResult = document.getElementById('screen-result');
    el.screenSettings = document.getElementById('screen-settings');

    el.viewfinder = document.getElementById('viewfinder');
    el.viewfinderWrap = document.getElementById('viewfinder-wrap');
    el.placeholder = document.getElementById('camera-placeholder');
    el.placeholderText = document.getElementById('camera-placeholder-text');
    el.hintStrip = document.getElementById('hint-strip');
    el.shutterFlash = document.getElementById('shutter-flash');

    el.resultThumb = document.getElementById('result-thumb');
    el.resultStatus = document.getElementById('result-status');
    el.resultInfo = document.getElementById('result-info');
    el.resultPreset = document.getElementById('result-preset');
    el.resultBody = document.getElementById('result-body');
    el.resultText = document.getElementById('result-text');

    el.settingsList = document.getElementById('settings-list');
    el.toast = document.getElementById('toast');

    el.skLeft = document.getElementById('sk-left');
    el.skCenter = document.getElementById('sk-center');
    el.skRight = document.getElementById('sk-right');

    el.editorOverlay = document.getElementById('editor-overlay');
    el.editorTitle = document.getElementById('editor-title');
    el.editorInput = document.getElementById('editor-input');
  }

  function loadStoredConfig() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        return mergeConfig(DEFAULT_CONFIG, JSON.parse(raw));
      }
    } catch (e) {}
    return cloneObj(DEFAULT_CONFIG);
  }

  function saveConfig(cfg) {
    state.config = mergeConfig(DEFAULT_CONFIG, cfg);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.config));
    } catch (e) {}
    updateTopBar();
  }

  function loadBundledConfig(done) {
    var xhr = new XMLHttpRequest();
    try {
      xhr.open('GET', 'config.json', true);
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) {
          return;
        }
        if ((xhr.status === 200 || xhr.status === 0) && xhr.responseText) {
          try {
            var bundled = JSON.parse(xhr.responseText);
            var stored = loadStoredConfig();
            var hasStored = false;
            try {
              hasStored = !!window.localStorage.getItem(STORAGE_KEY);
            } catch (e) {}
            var bundledVer = parseInt(bundled.configVersion, 10) || 0;
            var storedVer = parseInt(stored.configVersion, 10) || 0;
            if (!hasStored || bundledVer > storedVer) {
              saveConfig(mergeConfig(DEFAULT_CONFIG, bundled));
            } else {
              state.config = stored;
              updateTopBar();
            }
          } catch (err) {}
        }
        done();
      };
      xhr.onerror = function () {
        done();
      };
      xhr.send(null);
    } catch (e) {
      done();
    }
  }

  function getSolvePrompt() {
    var p = (state.config.prompt || '').replace(/^\s+|\s+$/g, '');
    return p || DEFAULT_PROMPT;
  }

  function getActivePreset() {
    return {
      index: 0,
      id: 'solve',
      shortLabel: 'РЕШИ',
      prompt: getSolvePrompt()
    };
  }

  function applyPreviewRotation() {
    if (!el.viewfinder || !el.viewfinderWrap) {
      return;
    }
    var angle = ((parseInt(state.config.previewRotation, 10) || 0) % 360 + 360) % 360;
    var wrapW = el.viewfinderWrap.clientWidth || 240;
    var wrapH = el.viewfinderWrap.clientHeight || 244;
    if (angle === 90 || angle === 270) {
      el.viewfinder.style.width = wrapH + 'px';
      el.viewfinder.style.height = wrapW + 'px';
    } else {
      el.viewfinder.style.width = wrapW + 'px';
      el.viewfinder.style.height = wrapH + 'px';
    }
    el.viewfinder.style.transform = 'translate(-50%, -50%) rotate(' + angle + 'deg)';
  }

  function showToast(msg, durationMs) {
    if (state.toastTimer) {
      window.clearTimeout(state.toastTimer);
    }
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    state.toastTimer = window.setTimeout(function () {
      el.toast.classList.add('hidden');
      state.toastTimer = null;
    }, durationMs || 1600);
  }

  function updateTopBar() {
    el.presetBadge.textContent = 'РЕШИ';

    var flash = state.config.flash || 'off';
    if (flash === 'torch') {
      el.flashBadge.textContent = '⚡ ВКЛ';
      el.flashBadge.className = 'badge badge-on';
    } else if (flash === 'auto') {
      el.flashBadge.textContent = '⚡ АВТО';
      el.flashBadge.className = 'badge badge-on';
    } else {
      el.flashBadge.textContent = '⚡ ВЫКЛ';
      el.flashBadge.className = 'badge badge-dim';
    }

    var mode = state.config.mode || 'demo';
    el.modeBadge.textContent = MODE_BADGES[mode] || 'DEMO';
    el.modeBadge.className = mode === 'demo' ? 'badge badge-demo' : 'badge badge-live';

    if (el.zoomBadge) {
      var z = ZOOM_STEPS[state.zoomIndex] || 1;
      if (z > 1) {
        el.zoomBadge.textContent = z.toFixed(1).replace('.0', '') + '×';
        el.zoomBadge.className = 'badge badge-demo';
      } else {
        el.zoomBadge.className = 'badge badge-dim hidden';
      }
    }

    if (el.batchBadge) {
      var q = state.pendingPhotos.length;
      if (q > 0) {
        el.batchBadge.textContent = '+' + q;
        el.batchBadge.className = 'badge badge-batch';
      } else {
        el.batchBadge.className = 'badge badge-batch hidden';
      }
    }

    if (el.hintStrip) {
      if (state.pendingPhotos.length > 0) {
        el.hintStrip.textContent = 'OK +кадр и решить · 5 отпр.(' + state.pendingPhotos.length + ') · ⌫ сброс';
      } else {
        el.hintStrip.textContent = 'OK решить · * +кадр · ↑↓ зум · # свет';
      }
    }

    applyPreviewRotation();
  }

  function loadHistory() {
    try {
      var raw = window.localStorage.getItem(HISTORY_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.length) {
          state.history = parsed.slice(0, MAX_HISTORY);
        }
      }
    } catch (e) {}
  }

  function pushHistory(entry) {
    state.history.unshift(entry);
    if (state.history.length > MAX_HISTORY) {
      state.history = state.history.slice(0, MAX_HISTORY);
    }
    state.historyIndex = 0;
    try {
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
    } catch (e) {
      // If localStorage quota is tight, drop thumbnails and keep text
      try {
        var slim = [];
        var i;
        for (i = 0; i < state.history.length; i++) {
          slim.push({
            text: state.history[i].text,
            status: state.history[i].status,
            info: state.history[i].info,
            presetLabel: state.history[i].presetLabel,
            dataUrl: ''
          });
        }
        window.localStorage.setItem(HISTORY_KEY, JSON.stringify(slim));
      } catch (e2) {}
    }
  }

  function showHistoryEntry(idx) {
    if (!state.history.length) {
      showToast('Пока нет снимков');
      return;
    }
    if (idx < 0) { idx = 0; }
    if (idx >= state.history.length) { idx = state.history.length - 1; }
    state.historyIndex = idx;
    var item = state.history[idx];
    if (item.dataUrl) {
      el.resultThumb.src = item.dataUrl;
    }
    var label = (idx + 1) + '/' + state.history.length + ' · ' + (item.status || 'Ответ');
    setResultView(label, 'status-ok', item.info || '', item.presetLabel || '', item.text || '');
    showScreen('result');
  }

  function updateSoftkeys() {
    if (state.editingField) {
      el.skLeft.textContent = 'Готово';
      el.skCenter.textContent = 'OK';
      el.skRight.textContent = 'Отмена';
      return;
    }
    if (state.screen === 'camera') {
      el.skLeft.textContent = 'Настр.';
      el.skCenter.textContent = state.pendingPhotos.length > 0 ? ('РЕШИТЬ(' + (state.pendingPhotos.length + 1) + ')') : 'РЕШИТЬ';
      el.skRight.textContent = state.pendingPhotos.length > 0 ? 'Сброс' : 'История';
    } else if (state.screen === 'result') {
      el.skLeft.textContent = 'Камера';
      el.skCenter.textContent = 'ЕЩЁ РАЗ';
      el.skRight.textContent = state.requestBusy ? 'Стоп' : 'Повтор';
    } else if (state.screen === 'settings') {
      el.skLeft.textContent = 'Сохран.';
      el.skCenter.textContent = 'ИЗМЕНИТЬ';
      el.skRight.textContent = 'Отмена';
    }
  }

  function showScreen(name) {
    state.screen = name;
    el.screenCamera.className = 'screen' + (name === 'camera' ? ' screen-active' : '');
    el.screenResult.className = 'screen' + (name === 'result' ? ' screen-active' : '');
    el.screenSettings.className = 'screen' + (name === 'settings' ? ' screen-active' : '');
    updateSoftkeys();
    if (name === 'camera') {
      applyPreviewRotation();
      ensureCamera();
    } else if (name === 'result') {
      el.resultBody.scrollTop = 0;
    }
  }

  function setPlaceholder(visible, text) {
    if (text) {
      el.placeholderText.textContent = text;
    }
    if (visible) {
      el.placeholder.classList.remove('hidden');
    } else {
      el.placeholder.classList.add('hidden');
    }
  }

  function triggerShutterFlash() {
    el.shutterFlash.classList.remove('hidden');
    window.setTimeout(function () {
      el.shutterFlash.classList.add('hidden');
    }, 110);
  }

  /* ================= Camera Layer ================= */

  function applyZoom(control) {
    var target = ZOOM_STEPS[state.zoomIndex] || 1;
    if (!control || !control.capabilities || !control.capabilities.zoomRatios || !control.capabilities.zoomRatios.length) {
      return 1;
    }
    var ratios = control.capabilities.zoomRatios;
    var best = ratios[0];
    var bestDiff = Math.abs(ratios[0] - target);
    var i, d;
    for (i = 1; i < ratios.length; i++) {
      d = Math.abs(ratios[i] - target);
      if (d < bestDiff) {
        bestDiff = d;
        best = ratios[i];
      }
    }
    try {
      control.zoom = best;
    } catch (e) {}
    return best;
  }

  function changeZoom(delta) {
    var next = state.zoomIndex + delta;
    if (next < 0) { next = 0; }
    if (next >= ZOOM_STEPS.length) { next = ZOOM_STEPS.length - 1; }
    if (next === state.zoomIndex) {
      showToast(delta > 0 ? 'Макс. зум ' + ZOOM_STEPS[next] + '×' : 'Мин. зум 1×', 900);
      return;
    }
    state.zoomIndex = next;
    if (state.cameraControl) {
      var actual = applyZoom(state.cameraControl);
      showToast('Зум: ' + actual.toFixed(1).replace('.0', '') + '×', 900);
    } else {
      showToast('Зум: ' + ZOOM_STEPS[next] + '×', 900);
    }
    updateTopBar();
  }

  function applyFlashMode(control, flashSetting) {
    if (!control || !control.capabilities) {
      return;
    }
    var modes = control.capabilities.flashModes;
    if (!modes || !modes.length) {
      return;
    }
    var target = 'off';
    if (flashSetting === 'torch') {
      if (modes.indexOf('torch') !== -1) {
        target = 'torch';
      } else if (modes.indexOf('on') !== -1) {
        target = 'on';
      }
    } else if (flashSetting === 'auto') {
      if (modes.indexOf('auto') !== -1) {
        target = 'auto';
      }
    } else if (modes.indexOf('off') !== -1) {
      target = 'off';
    } else {
      target = modes[0];
    }
    try {
      control.flashMode = target;
    } catch (e) {}
  }

  function pickBestPictureSize(sizes) {
    if (!sizes || !sizes.length) {
      return { width: 640, height: 480 };
    }
    var best = sizes[0];
    var bestScore = -1;
    var i, s, area, score;
    for (i = 0; i < sizes.length; i++) {
      s = sizes[i];
      area = (s.width || 0) * (s.height || 0);
      // Prefer VGA (640x480) or largest up to ~1.3MP so upload stays snappy on 4G/512MB RAM
      if (area <= 1280 * 960) {
        score = area;
      } else {
        score = 1280 * 960 - (area - 1280 * 960) / 10;
      }
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  }

  function pickBestPreviewSize(sizes) {
    if (!sizes || !sizes.length) {
      return { width: 320, height: 240 };
    }
    var best = sizes[0];
    var bestDiff = 99999999;
    var i, s, diff;
    for (i = 0; i < sizes.length; i++) {
      s = sizes[i];
      diff = Math.abs((s.width || 0) * (s.height || 0) - 320 * 240);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = s;
      }
    }
    return best;
  }

  function attachStreamToVideo(obj) {
    try {
      if ('mozSrcObject' in el.viewfinder) {
        el.viewfinder.mozSrcObject = obj;
      } else {
        el.viewfinder.srcObject = obj;
      }
    } catch (e) {
      try {
        el.viewfinder.srcObject = obj;
      } catch (e2) {}
    }
    try {
      var p = el.viewfinder.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function () {});
      }
    } catch (e3) {}
  }

  function startMozCamera() {
    var list;
    try {
      list = navigator.mozCameras.getListOfCameras();
    } catch (e) {
      startGumCamera();
      return;
    }
    if (!list || !list.length) {
      startGumCamera();
      return;
    }
    var camId = list[0];
    var opts = {
      mode: 'picture',
      previewSize: { width: 320, height: 240 }
    };

    var promise;
    try {
      promise = navigator.mozCameras.getCamera(camId, opts);
    } catch (err) {
      startGumCamera();
      return;
    }

    promise.then(function (result) {
      state.cameraStarting = false;
      var ctrl = result && result.camera ? result.camera : result;
      if (!ctrl) {
        startGumCamera();
        return;
      }
      state.cameraType = 'moz';
      state.cameraControl = ctrl;

      if (ctrl.capabilities) {
        var previewSize = pickBestPreviewSize(ctrl.capabilities.previewSizes);
        try {
          if (typeof ctrl.setConfiguration === 'function') {
            ctrl.setConfiguration({
              mode: 'picture',
              previewSize: previewSize
            });
          }
        } catch (eCfg) {}
        applyFlashMode(ctrl, state.config.flash);
        applyZoom(ctrl);
      }

      attachStreamToVideo(ctrl);
      setPlaceholder(false);
    }, function (err) {
      state.cameraStarting = false;
      startGumCamera(err && err.name ? err.name : 'mozCameras недоступна');
    });
  }

  function startGumCamera(prevErr) {
    var getStream = null;
    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
      getStream = function (constraints, ok, fail) {
        navigator.mediaDevices.getUserMedia(constraints).then(ok, fail);
      };
    } else if (typeof navigator.mozGetUserMedia === 'function') {
      getStream = function (constraints, ok, fail) {
        navigator.mozGetUserMedia(constraints, ok, fail);
      };
    } else if (typeof navigator.getUserMedia === 'function') {
      getStream = function (constraints, ok, fail) {
        navigator.getUserMedia(constraints, ok, fail);
      };
    }

    if (!getStream) {
      state.cameraStarting = false;
      setPlaceholder(true, 'Камера недоступна' + (prevErr ? ' (' + prevErr + ')' : ''));
      return;
    }

    getStream(
      { video: { width: 640, height: 480 } },
      function (stream) {
        state.cameraStarting = false;
        state.cameraType = 'gum';
        state.mediaStream = stream;
        attachStreamToVideo(stream);
        setPlaceholder(false);
      },
      function (err) {
        state.cameraStarting = false;
        var name = (err && (err.name || err.message)) || prevErr || 'ошибка';
        setPlaceholder(true, 'Нет доступа к камере: ' + name + '\nПроверь права в настройках.');
      }
    );
  }

  function ensureCamera() {
    if (state.cameraControl || state.mediaStream || state.cameraStarting) {
      if (state.cameraType === 'moz' && state.cameraControl && typeof state.cameraControl.resumePreview === 'function') {
        try {
          state.cameraControl.resumePreview();
        } catch (e) {}
      }
      return;
    }
    state.cameraStarting = true;
    setPlaceholder(true, 'Запуск камеры...');
    if (navigator.mozCameras && typeof navigator.mozCameras.getListOfCameras === 'function') {
      startMozCamera();
    } else {
      startGumCamera();
    }
  }

  function releaseCamera() {
    state.cameraStarting = false;
    if (state.cameraControl) {
      var ctrl = state.cameraControl;
      state.cameraControl = null;
      try {
        if (typeof ctrl.release === 'function') {
          ctrl.release();
        }
      } catch (e) {}
    }
    if (state.mediaStream) {
      var tracks = state.mediaStream.getTracks ? state.mediaStream.getTracks() : [];
      var i;
      for (i = 0; i < tracks.length; i++) {
        try {
          tracks[i].stop();
        } catch (e2) {}
      }
      state.mediaStream = null;
    }
    state.cameraType = null;
    try {
      if ('mozSrcObject' in el.viewfinder) {
        el.viewfinder.mozSrcObject = null;
      } else {
        el.viewfinder.srcObject = null;
      }
    } catch (e3) {}
  }

  function blobToDataUrl(blob, ok, fail) {
    var reader = new FileReader();
    reader.onload = function () {
      ok(reader.result);
    };
    reader.onerror = function () {
      fail(new Error('Не удалось прочитать JPEG'));
    };
    reader.readAsDataURL(blob);
  }

  function extractBase64(dataUrl) {
    var comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  }

  function setLastObjectUrl(blob) {
    if (state.lastObjectUrl && window.URL && window.URL.revokeObjectURL) {
      try {
        window.URL.revokeObjectURL(state.lastObjectUrl);
      } catch (e) {}
    }
    if (blob && window.URL && window.URL.createObjectURL) {
      state.lastObjectUrl = window.URL.createObjectURL(blob);
      el.resultThumb.src = state.lastObjectUrl;
    }
  }

  function captureWithMozCamera(ok, fail) {
    var ctrl = state.cameraControl;
    var picSize = ctrl.capabilities ? pickBestPictureSize(ctrl.capabilities.pictureSizes) : { width: 640, height: 480 };
    var format = 'jpeg';
    if (ctrl.capabilities && ctrl.capabilities.fileFormats && ctrl.capabilities.fileFormats.length) {
      format = ctrl.capabilities.fileFormats.indexOf('jpeg') !== -1 ? 'jpeg' : ctrl.capabilities.fileFormats[0];
    }

    var opts = {
      pictureSize: picSize,
      fileFormat: format,
      rotation: state.config.rotation || 0
    };

    ctrl.takePicture(opts).then(function (blob) {
      try {
        if (typeof ctrl.resumePreview === 'function') {
          ctrl.resumePreview();
        }
      } catch (e) {}

      blobToDataUrl(blob, function (dataUrl) {
        ok({
          blob: blob,
          dataUrl: dataUrl,
          base64: extractBase64(dataUrl),
          width: picSize.width,
          height: picSize.height,
          sizeKb: Math.max(1, Math.round((blob.size || 0) / 1024))
        });
      }, fail);
    }, function (err) {
      try {
        if (typeof ctrl.resumePreview === 'function') {
          ctrl.resumePreview();
        }
      } catch (e2) {}
      fail(err || new Error('Ошибка takePicture'));
    });
  }

  function captureWithCanvas(ok, fail) {
    var vw = el.viewfinder.videoWidth || 640;
    var vh = el.viewfinder.videoHeight || 480;
    var rot = (state.config.rotation || 0) % 360;
    var swapped = rot === 90 || rot === 270;
    var canvas = document.createElement('canvas');
    canvas.width = swapped ? vh : vw;
    canvas.height = swapped ? vw : vh;
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      fail(new Error('Canvas недоступен'));
      return;
    }
    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(rot * Math.PI / 180);
    ctx.drawImage(el.viewfinder, -vw / 2, -vh / 2, vw, vh);
    ctx.restore();

    var quality = state.config.quality || 0.8;
    var dataUrl;
    try {
      dataUrl = canvas.toDataURL('image/jpeg', quality);
    } catch (e) {
      fail(e);
      return;
    }
    var base64 = extractBase64(dataUrl);
    var sizeBytes = Math.round((base64.length * 3) / 4);
    ok({
      blob: null,
      dataUrl: dataUrl,
      base64: base64,
      width: canvas.width,
      height: canvas.height,
      sizeKb: Math.max(1, Math.round(sizeBytes / 1024))
    });
  }

  function sendPendingBatch() {
    if (!state.pendingPhotos.length) {
      showToast('Нет отложенных кадров');
      return;
    }
    var batch = state.pendingPhotos.slice(0);
    state.pendingPhotos = [];
    state.lastPhotos = batch;
    updateTopBar();
    updateSoftkeys();
    showBatchThumb(batch[0]);
    showScreen('result');
    sendPhotos(batch, 0);
  }

  function clearPendingBatch() {
    if (!state.pendingPhotos.length) {
      return;
    }
    state.pendingPhotos = [];
    updateTopBar();
    updateSoftkeys();
    showToast('Пачка сброшена', 1000);
  }

  function showBatchThumb(photo) {
    if (!photo) {
      return;
    }
    if (photo.blob) {
      setLastObjectUrl(photo.blob);
    } else if (photo.dataUrl) {
      el.resultThumb.src = photo.dataUrl;
    }
  }

  function captureAction(queueOnly) {
    if (state.cameraBusy) {
      return;
    }
    if (queueOnly && state.pendingPhotos.length >= MAX_BATCH) {
      showToast('Макс. ' + MAX_BATCH + ' кадра. Жми OK!', 1600);
      return;
    }
    if (!state.cameraControl && !state.mediaStream) {
      showToast('Камера ещё запускается...');
      ensureCamera();
      return;
    }

    state.cameraBusy = true;
    triggerShutterFlash();

    var onCaptured = function (photo) {
      state.cameraBusy = false;

      if (queueOnly) {
        state.pendingPhotos.push(photo);
        updateTopBar();
        updateSoftkeys();
        showToast('Кадр ' + state.pendingPhotos.length + '/' + MAX_BATCH + ' добавлен (* ещё, OK решить)', 1500);
        return;
      }

      var batch = state.pendingPhotos.slice(0);
      if (batch.length < MAX_BATCH) {
        batch.push(photo);
      }
      state.pendingPhotos = [];
      state.lastPhotos = batch;
      updateTopBar();
      updateSoftkeys();
      showBatchThumb(batch[0]);
      showScreen('result');
      sendPhotos(batch, 0);
    };

    var onFailed = function (err) {
      state.cameraBusy = false;
      var msg = (err && (err.message || err.name)) || 'Неизвестная ошибка камеры';
      showToast('Ошибка съёмки: ' + msg, 2400);
    };

    if (state.cameraType === 'moz' && state.cameraControl) {
      captureWithMozCamera(onCaptured, onFailed);
    } else if (state.cameraType === 'gum' && state.mediaStream) {
      captureWithCanvas(onCaptured, onFailed);
    } else {
      onFailed(new Error('Камера не инициализирована'));
    }
  }

  /* ================= Network / AI Layer ================= */

  function setResultView(statusText, statusClass, infoText, presetText, bodyText) {
    el.resultStatus.textContent = statusText;
    el.resultStatus.className = 'status-pill ' + statusClass;
    el.resultInfo.textContent = infoText || '';
    el.resultPreset.textContent = presetText || '';
    el.resultText.textContent = bodyText || '';
    el.resultBody.scrollTop = 0;
  }

  function cancelActiveRequest() {
    if (state.retryTimer) {
      window.clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    if (state.activeXhr) {
      try {
        state.activeXhr.abort();
      } catch (e) {}
      state.activeXhr = null;
    }
    state.requestBusy = false;
    updateSoftkeys();
  }

  function cleanDisplayText(text) {
    var out = (text || '').replace(/\r\n/g, '\n');
    out = out.replace(/\\text\{([^}]*)\}/g, '$1');
    out = out.replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g, '$1/$2');
    out = out.replace(/\\pi\b/g, 'π');
    out = out.replace(/\\times/g, '×');
    out = out.replace(/\\cdot/g, '·');
    out = out.replace(/\\\(|\\\)|\\\[|\\\]/g, '');
    out = out.replace(/\$\$/g, '');
    out = out.replace(/\$/g, '');
    out = out.replace(/^#{1,6}\s+/gm, '');
    out = out.replace(/\*\*([^*]+)\*\*/g, '$1');
    out = out.replace(/\*([^*]+)\*/g, '$1');
    out = out.replace(/\n{3,}/g, '\n\n');
    out = out.replace(/^\s+|\s+$/g, '');
    return out;
  }

  function parseAnswer(rawText, mode, httpStatus) {
    var trimmed = (rawText || '').replace(/^\s+|\s+$/g, '');
    if (!trimmed) {
      return 'Пустой ответ от сервера.';
    }
    try {
      var data = JSON.parse(trimmed);
      if (mode === 'openai' && data.choices && data.choices[0] && data.choices[0].message) {
        var msg = data.choices[0].message;
        if (typeof msg.content === 'string' && msg.content.replace(/^\s+|\s+$/g, '')) {
          return cleanDisplayText(msg.content);
        }
        if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.replace(/^\s+|\s+$/g, '')) {
          return cleanDisplayText(msg.reasoning_content);
        }
      }
      if (mode === 'gemini' && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) {
        var parts = data.candidates[0].content.parts;
        var out = [];
        var i;
        for (i = 0; i < parts.length; i++) {
          if (parts[i] && parts[i].text) {
            out.push(parts[i].text);
          }
        }
        if (out.length) {
          return cleanDisplayText(out.join('\n'));
        }
      }
      if (data.error) {
        var code = data.error.code ? String(data.error.code) : '';
        var emsg = typeof data.error.message === 'string' ? data.error.message : '';
        if (code === '1305') {
          return 'Сервер ИИ временно перегружен (1305). Нажми «Повтор» через пару секунд.';
        }
        if (code === '1113') {
          return 'Для этой модели нужен баланс/тариф. В бесплатном тарифе Z.ai используй glm-4.6v-flash.';
        }
        if (httpStatus === 401 || httpStatus === 403) {
          return 'Ошибка доступа (' + httpStatus + '). Проверь API ключ в настройках.';
        }
        if (emsg) {
          return 'Ошибка API' + (code ? ' (' + code + ')' : '') + ': ' + emsg;
        }
      }
      if (typeof data.answer === 'string') { return cleanDisplayText(data.answer); }
      if (typeof data.text === 'string') { return cleanDisplayText(data.text); }
      if (typeof data.reply === 'string') { return cleanDisplayText(data.reply); }
      if (typeof data.result === 'string') { return cleanDisplayText(data.result); }
      if (typeof data.message === 'string') { return cleanDisplayText(data.message); }
      return trimmed;
    } catch (e) {
      return cleanDisplayText(trimmed);
    }
  }

  function buildRequest(photos, preset) {
    var cfg = state.config;
    var mode = cfg.mode || 'demo';
    var url = (cfg.url || '').replace(/^\s+|\s+$/g, '');
    var headers = { 'Content-Type': 'application/json' };
    var promptText = preset.prompt;
    if (photos.length > 1) {
      promptText = promptText + '\nПриложено ' + photos.length + ' фото (части одного или нескольких заданий) — объедини их и реши.';
    }
    var payload, i;

    if (mode === 'webhook') {
      if (!url) {
        return { error: 'Укажи URL сервера в настройках (или в config.json).' };
      }
      if (cfg.apiKey) {
        headers.Authorization = 'Bearer ' + cfg.apiKey;
      }
      var imgs = [];
      for (i = 0; i < photos.length; i++) {
        imgs.push({
          base64: photos[i].base64,
          data_url: photos[i].dataUrl,
          width: photos[i].width,
          height: photos[i].height,
          mime_type: 'image/jpeg'
        });
      }
      payload = {
        images: imgs,
        image_base64: photos[0].base64,
        image_data_url: photos[0].dataUrl,
        mime_type: 'image/jpeg',
        width: photos[0].width,
        height: photos[0].height,
        prompt: promptText,
        preset_id: preset.id,
        device: 'Nokia 6300 4G'
      };
      return { url: url, headers: headers, body: JSON.stringify(payload) };
    }

    if (mode === 'openai') {
      if (!url) {
        url = 'https://api.openai.com/v1/chat/completions';
      }
      if (cfg.apiKey) {
        headers.Authorization = 'Bearer ' + cfg.apiKey;
      }
      var content = [{ type: 'text', text: promptText }];
      for (i = 0; i < photos.length; i++) {
        content.push({
          type: 'image_url',
          image_url: { url: photos[i].dataUrl }
        });
      }
      var useThinking = !!cfg.thinking;
      payload = {
        model: cfg.model || 'google/gemini-3.8-flash',
        max_tokens: useThinking ? 4096 : 2048,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: content
          }
        ]
      };
      if (url.indexOf('api.z.ai') !== -1 || url.indexOf('bigmodel.cn') !== -1) {
        payload.thinking = { type: useThinking ? 'enabled' : 'disabled' };
      }
      return { url: url, headers: headers, body: JSON.stringify(payload) };
    }

    if (mode === 'gemini') {
      var model = cfg.model || 'gemini-3.8-flash';
      if (!url) {
        url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
      }
      if (!cfg.apiKey) {
        return { error: 'Укажи API ключ Gemini в настройках (или в config.json).' };
      }
      url = url + (url.indexOf('?') === -1 ? '?' : '&') + 'key=' + encodeURIComponent(cfg.apiKey);
      var parts = [{ text: promptText }];
      for (i = 0; i < photos.length; i++) {
        parts.push({
          inline_data: {
            mime_type: 'image/jpeg',
            data: photos[i].base64
          }
        });
      }
      payload = {
        contents: [{ parts: parts }]
      };
      return { url: url, headers: headers, body: JSON.stringify(payload) };
    }

    return { error: 'Неизвестный режим связи: ' + mode };
  }

  function sendPhotos(photos, attempt) {
    if (!photos || !photos.length) {
      return;
    }
    var tryNum = attempt || 0;
    cancelActiveRequest();

    var preset = getActivePreset();
    var totalKb = 0;
    var i;
    for (i = 0; i < photos.length; i++) {
      totalKb += photos[i].sizeKb || 0;
    }
    var info = (photos.length > 1 ? (photos.length + ' фото · ') : (photos[0].width + '×' + photos[0].height + ' · ')) + totalKb + ' КБ';
    var mode = state.config.mode || 'demo';

    if (mode === 'demo') {
      setResultView(
        'DEMO OK',
        'status-demo',
        info,
        preset.shortLabel,
        'Снимки готовы (' + photos.length + ' шт.)!\n\n' +
          'Сейчас включён локальный DEMO-режим (без отправки в сеть).\n' +
          'Открой «Настр.» или заполни config.json на ПК.'
      );
      updateSoftkeys();
      return;
    }

    var req = buildRequest(photos, preset);
    if (req.error) {
      setResultView('Нет конфига', 'status-err', info, preset.shortLabel, req.error);
      updateSoftkeys();
      return;
    }

    var startedAt = Date.now();
    var xhr = createXhr();
    state.activeXhr = xhr;
    state.requestBusy = true;
    updateSoftkeys();

    setResultView(
      tryNum > 0 ? 'Повтор...' : 'Отправка...',
      'status-wait',
      info,
      preset.shortLabel,
      tryNum > 0 ? 'Сервер был занят, пробую ещё раз...' : (state.config.thinking ? 'Думаю (может занять 25-50с)...' : 'Жду ответ от ИИ...')
    );

    xhr.timeout = state.config.thinking ? Math.max(75000, state.config.timeoutMs || 45000) : Math.max(45000, state.config.timeoutMs || 45000);
    xhr.open('POST', req.url, true);

    var headerKey;
    for (headerKey in req.headers) {
      if (Object.prototype.hasOwnProperty.call(req.headers, headerKey)) {
        try {
          xhr.setRequestHeader(headerKey, req.headers[headerKey]);
        } catch (eHdr) {}
      }
    }

    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || state.activeXhr !== xhr) {
        return;
      }
      state.activeXhr = null;
      state.requestBusy = false;
      updateSoftkeys();

      var sec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (xhr.status >= 200 && xhr.status < 300) {
        var answer = parseAnswer(xhr.responseText, mode, xhr.status);
        var okStatus = 'Готово · ' + sec + 'с';
        setResultView(okStatus, 'status-ok', info, preset.shortLabel, answer);
        pushHistory({
          text: answer,
          status: okStatus,
          info: info,
          presetLabel: preset.shortLabel,
          dataUrl: photos[0].dataUrl
        });
      } else if (xhr.status === 429 && tryNum < 1 && (xhr.responseText || '').indexOf('1305') !== -1) {
        state.requestBusy = true;
        updateSoftkeys();
        setResultView('Занят (429)', 'status-wait', info, preset.shortLabel, 'Сервер временно перегружен. Автоповтор через 2 сек...');
        state.retryTimer = window.setTimeout(function () {
          state.retryTimer = null;
          sendPhotos(photos, tryNum + 1);
        }, 2000);
      } else if (xhr.status === 0) {
        setResultView(
          'Нет сети',
          'status-err',
          info,
          preset.shortLabel,
          'Запрос не дошёл.\nПроверь, что у Wi-Fi или 4G на телефоне есть доступ в интернет (и правильный адрес сервера).'
        );
      } else {
        setResultView(
          'HTTP ' + xhr.status,
          'status-err',
          info,
          preset.shortLabel,
          parseAnswer(xhr.responseText, mode, xhr.status)
        );
      }
    };

    xhr.ontimeout = function () {
      if (state.activeXhr !== xhr) {
        return;
      }
      state.activeXhr = null;
      state.requestBusy = false;
      updateSoftkeys();
      setResultView('Таймаут', 'status-err', info, preset.shortLabel, 'Сервер не ответил вовремя.');
    };

    xhr.onerror = function () {
      if (state.activeXhr !== xhr) {
        return;
      }
      state.activeXhr = null;
      state.requestBusy = false;
      updateSoftkeys();
      setResultView('Ошибка сети', 'status-err', info, preset.shortLabel, 'Не удалось подключиться. Проверь интернет и адрес сервера.');
    };

    try {
      xhr.send(req.body);
    } catch (eSend) {
      state.activeXhr = null;
      state.requestBusy = false;
      updateSoftkeys();
      setResultView('Ошибка', 'status-err', info, preset.shortLabel, String(eSend));
    }
  }

  /* ================= Settings UI ================= */

  function getSettingsItems(cfg) {
    return [
      {
        key: 'mode',
        label: 'Режим связи',
        type: 'cycle',
        values: MODE_ORDER,
        display: MODE_LABELS[cfg.mode] || cfg.mode
      },
      {
        key: 'url',
        label: 'URL (endpoint / webhook)',
        type: 'text',
        display: cfg.url || '(не задан)'
      },
      {
        key: 'apiKey',
        label: 'API ключ / Bearer токен',
        type: 'password',
        display: cfg.apiKey ? ('••••' + cfg.apiKey.slice(-4)) : '(пусто)'
      },
      {
        key: 'model',
        label: 'Модель (OpenAI / Gemini)',
        type: 'text',
        display: cfg.model || '(по умолч.)'
      },
      {
        key: 'thinking',
        label: 'Мышление Z.ai (thinking)',
        type: 'cycle',
        values: [false, true],
        display: cfg.thinking ? 'Вкл (точнее, медленнее)' : 'Выкл (быстро)'
      },
      {
        key: 'previewRotation',
        label: 'Поворот превью (экран)',
        type: 'cycle',
        values: ROTATION_ORDER,
        display: (parseInt(cfg.previewRotation, 10) || 0) + '°'
      },
      {
        key: 'rotation',
        label: 'Поворот фото (отправка)',
        type: 'cycle',
        values: ROTATION_ORDER,
        display: (parseInt(cfg.rotation, 10) || 0) + '°'
      },
      {
        key: 'quality',
        label: 'Качество JPEG (canvas)',
        type: 'cycle',
        values: QUALITY_ORDER,
        display: Math.round((cfg.quality || 0.8) * 100) + '%'
      },
      {
        key: 'flash',
        label: 'Подсветка / вспышка',
        type: 'cycle',
        values: FLASH_ORDER,
        display: cfg.flash === 'torch' ? 'Включена' : (cfg.flash === 'auto' ? 'Авто' : 'Выключена')
      },
      {
        key: 'prompt',
        label: 'Промпт (Реши)',
        type: 'text',
        display: cfg.prompt || DEFAULT_PROMPT
      },
      {
        key: 'reset',
        label: 'Сбросить настройки',
        type: 'action',
        display: 'Нажми OK для сброса'
      }
    ];
  }

  function openSettings() {
    state.settingsDraft = cloneObj(state.config);
    state.settingsIndex = 0;
    renderSettings();
    showScreen('settings');
  }

  function renderSettings() {
    var items = getSettingsItems(state.settingsDraft);
    el.settingsList.innerHTML = '';
    var i, item, row, lbl, val, focusedEl = null;

    for (i = 0; i < items.length; i++) {
      item = items[i];
      row = document.createElement('div');
      row.className = 'setting-item' + (i === state.settingsIndex ? ' focused' : '');

      lbl = document.createElement('div');
      lbl.className = 'setting-label';
      lbl.textContent = item.label;

      val = document.createElement('div');
      val.className = 'setting-value';
      val.textContent = item.display;

      row.appendChild(lbl);
      row.appendChild(val);
      el.settingsList.appendChild(row);

      if (i === state.settingsIndex) {
        focusedEl = row;
      }
    }

    if (focusedEl && typeof focusedEl.scrollIntoView === 'function') {
      try {
        focusedEl.scrollIntoView(false);
      } catch (e) {}
    }
  }

  function cycleSetting(item) {
    var current = state.settingsDraft[item.key];
    var idx = item.values.indexOf(current);
    var next = item.values[(idx + 1) % item.values.length];
    state.settingsDraft[item.key] = next;
    renderSettings();
  }

  function openEditor(item) {
    state.editingField = item;
    el.editorTitle.textContent = item.label;
    el.editorInput.type = item.type === 'password' ? 'password' : 'text';
    el.editorInput.value = state.settingsDraft[item.key] || '';
    el.editorOverlay.classList.remove('hidden');
    updateSoftkeys();
    window.setTimeout(function () {
      try {
        el.editorInput.focus();
      } catch (e) {}
    }, 30);
  }

  function closeEditor(save) {
    if (state.editingField && save) {
      state.settingsDraft[state.editingField.key] = (el.editorInput.value || '').replace(/^\s+|\s+$/g, '');
    }
    state.editingField = null;
    try {
      el.editorInput.blur();
    } catch (e) {}
    el.editorOverlay.classList.add('hidden');
    renderSettings();
    updateSoftkeys();
  }

  function commitSettings() {
    saveConfig(state.settingsDraft);
    applyFlashMode(state.cameraControl, state.config.flash);
    showToast('Настройки сохранены');
    showScreen('camera');
  }

  /* ================= Preset / Flash Helpers ================= */

  function toggleFlash() {
    var idx = FLASH_ORDER.indexOf(state.config.flash || 'off');
    var next = FLASH_ORDER[(idx + 1) % FLASH_ORDER.length];
    state.config.flash = next;
    saveConfig(state.config);
    applyFlashMode(state.cameraControl, next);
    showToast(next === 'torch' ? 'Подсветка ВКЛ' : (next === 'auto' ? 'Вспышка АВТО' : 'Подсветка ВЫКЛ'), 1100);
  }

  function openHistory() {
    if (state.history.length) {
      showHistoryEntry(0);
    } else if (state.lastPhotos && state.lastPhotos.length) {
      showScreen('result');
    } else {
      showToast('Пока нет ответов');
    }
  }

  /* ================= Keyboard Handling ================= */

  function handleEditorKey(e) {
    var k = e.key;
    if (k === 'Enter' || k === 'SoftLeft') {
      e.preventDefault();
      closeEditor(true);
    } else if (k === 'SoftRight') {
      e.preventDefault();
      closeEditor(false);
    } else if (k === 'Backspace' && el.editorInput.value === '') {
      e.preventDefault();
      closeEditor(false);
    }
  }

  function handleCameraKey(e) {
    var k = e.key;
    if (k === 'Enter' || k === 'Camera' || k === 'Call') {
      e.preventDefault();
      captureAction(false);
    } else if (k === '*') {
      e.preventDefault();
      captureAction(true);
    } else if (k === '5' && state.pendingPhotos.length > 0) {
      e.preventDefault();
      sendPendingBatch();
    } else if (k === 'ArrowUp') {
      e.preventDefault();
      changeZoom(1);
    } else if (k === 'ArrowDown') {
      e.preventDefault();
      changeZoom(-1);
    } else if (k === 'SoftLeft') {
      e.preventDefault();
      openSettings();
    } else if (k === 'SoftRight') {
      e.preventDefault();
      if (state.pendingPhotos.length > 0) {
        clearPendingBatch();
      } else {
        openHistory();
      }
    } else if (k === '0') {
      e.preventDefault();
      openHistory();
    } else if (k === 'Backspace' && state.pendingPhotos.length > 0) {
      e.preventDefault();
      clearPendingBatch();
    } else if (k === '#') {
      e.preventDefault();
      toggleFlash();
    }
  }

  function handleResultKey(e) {
    var k = e.key;
    if (k === 'SoftLeft' || k === 'Backspace') {
      e.preventDefault();
      cancelActiveRequest();
      showScreen('camera');
    } else if (k === 'Enter' || k === 'Camera') {
      e.preventDefault();
      cancelActiveRequest();
      showScreen('camera');
    } else if (k === 'SoftRight') {
      e.preventDefault();
      if (state.requestBusy) {
        cancelActiveRequest();
        showToast('Запрос отменён');
      } else if (state.lastPhotos && state.lastPhotos.length) {
        sendPhotos(state.lastPhotos, 0);
      }
    } else if (k === 'ArrowLeft') {
      if (state.history.length > 1 && state.historyIndex > 0) {
        e.preventDefault();
        showHistoryEntry(state.historyIndex - 1);
      }
    } else if (k === 'ArrowRight') {
      if (state.history.length > 1 && state.historyIndex < state.history.length - 1) {
        e.preventDefault();
        showHistoryEntry(state.historyIndex + 1);
      }
    } else if (k === 'ArrowUp') {
      e.preventDefault();
      el.resultBody.scrollTop = Math.max(0, el.resultBody.scrollTop - 44);
    } else if (k === 'ArrowDown') {
      e.preventDefault();
      el.resultBody.scrollTop = el.resultBody.scrollTop + 44;
    }
  }

  function handleSettingsKey(e) {
    var k = e.key;
    var items = getSettingsItems(state.settingsDraft);
    if (k === 'ArrowUp') {
      e.preventDefault();
      state.settingsIndex = (state.settingsIndex - 1 + items.length) % items.length;
      renderSettings();
    } else if (k === 'ArrowDown') {
      e.preventDefault();
      state.settingsIndex = (state.settingsIndex + 1) % items.length;
      renderSettings();
    } else if (k === 'Enter') {
      e.preventDefault();
      var item = items[state.settingsIndex];
      if (item.type === 'cycle') {
        cycleSetting(item);
      } else if (item.type === 'action' && item.key === 'reset') {
        state.settingsDraft = cloneObj(DEFAULT_CONFIG);
        renderSettings();
        showToast('Сброшено (нажми Сохран.)', 1300);
      } else {
        openEditor(item);
      }
    } else if (k === 'SoftLeft') {
      e.preventDefault();
      commitSettings();
    } else if (k === 'SoftRight' || k === 'Backspace') {
      e.preventDefault();
      showScreen('camera');
    }
  }

  function onKeyDown(e) {
    if (state.editingField) {
      handleEditorKey(e);
      return;
    }
    if (state.screen === 'camera') {
      handleCameraKey(e);
    } else if (state.screen === 'result') {
      handleResultKey(e);
    } else if (state.screen === 'settings') {
      handleSettingsKey(e);
    }
  }

  function bindEvents() {
    document.addEventListener('keydown', onKeyDown, false);

    // Allow clicking softkeys when previewing in desktop browser
    el.skLeft.addEventListener('click', function () {
      onKeyDown({ key: 'SoftLeft', preventDefault: function () {} });
    }, false);
    el.skCenter.addEventListener('click', function () {
      onKeyDown({ key: 'Enter', preventDefault: function () {} });
    }, false);
    el.skRight.addEventListener('click', function () {
      onKeyDown({ key: 'SoftRight', preventDefault: function () {} });
    }, false);

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        releaseCamera();
      } else if (state.screen === 'camera') {
        ensureCamera();
      }
    }, false);

    window.addEventListener('resize', applyPreviewRotation, false);
    window.addEventListener('beforeunload', function () {
      cancelActiveRequest();
      releaseCamera();
    }, false);
  }

  function init() {
    cacheElements();
    state.config = loadStoredConfig();
    loadHistory();
    updateTopBar();
    updateSoftkeys();
    bindEvents();
    loadBundledConfig(function () {
      ensureCamera();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, false);
  } else {
    init();
  }
})();
