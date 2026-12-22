"""Generate clean 56x56 and 112x112 PNG icons for AI Camera (pure stdlib)."""
import math
import os
import struct
import zlib


def _chunk(tag, data):
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def write_png(path, width, height, rgba_bytes):
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(rgba_bytes[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + _chunk(b"IEND", b"")
    )
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)


def clamp(v):
    return 0 if v < 0 else (255 if v > 255 else int(v))


def render_icon(size):
    buf = bytearray(size * size * 4)
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    r_outer = size * 0.44
    corner = size * 0.22

    for y in range(size):
        for x in range(size):
            # Rounded-square background mask
            dx = abs(x - cx) - (r_outer - corner)
            dy = abs(y - cy) - (r_outer - corner)
            sdf_box = math.hypot(max(dx, 0.0), max(dy, 0.0)) + min(max(dx, dy), 0.0) - corner

            if sdf_box > 1.0:
                continue

            alpha = 1.0 if sdf_box <= 0.0 else max(0.0, 1.0 - sdf_box)

            # Deep navy -> electric blue gradient
            t = (x + y) / (2.0 * (size - 1))
            r = 12 + 16 * t
            g = 24 + 44 * t
            b = 42 + 78 * t

            # Subtle border
            if sdf_box > -size * 0.035:
                r = 76
                g = 158
                b = 255

            # Camera lens circle
            dist = math.hypot(x - cx, y - cy)
            lens_r = size * 0.27
            ring_w = size * 0.048
            if abs(dist - lens_r) <= ring_w:
                r, g, b = 110, 196, 255
            elif dist < lens_r - ring_w:
                inner_t = dist / max(1.0, (lens_r - ring_w))
                r = 10 + 18 * inner_t
                g = 36 + 70 * inner_t
                b = 68 + 115 * inner_t

                # Inner core spark (AI dot)
                if dist < size * 0.085:
                    r, g, b = 225, 244, 255

                # Lens highlight
                hl = math.hypot(x - (cx - size * 0.08), y - (cy - size * 0.08))
                if hl < size * 0.055:
                    r, g, b = 190, 232, 255

            # Small amber LED / shutter spark at top-right inside icon
            sx = cx + size * 0.26
            sy = cy - size * 0.25
            if math.hypot(x - sx, y - sy) <= size * 0.055:
                r, g, b = 255, 196, 46

            idx = (y * size + x) * 4
            buf[idx] = clamp(r)
            buf[idx + 1] = clamp(g)
            buf[idx + 2] = clamp(b)
            buf[idx + 3] = clamp(alpha * 255)

    return bytes(buf)


if __name__ == "__main__":
    base = os.path.dirname(os.path.abspath(__file__))
    for sz in (56, 112):
        out_path = os.path.join(base, "icons", f"icon-{sz}.png")
        write_png(out_path, sz, sz, render_icon(sz))
        print(f"Created {out_path}")
