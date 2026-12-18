#!/usr/bin/env python3
"""生成扩展图标（纯标准库，无 Pillow 依赖）。

图形：石墨圆角方块 + 白色**字母 L，内角里嵌着一块与两条墙都隔开一道等宽缝的方块**。

为什么是石墨，不是靛紫：
  界面本身已经"无色"了 —— 彩色只属于容器身份（左边缘那条 3px 的边、那颗圆点、
  标签组）。图标如果还带一支靛蓝，它就成了整个产品里唯一一块"没有理由的彩色"，
  而且和界面里任何东西都不是同一个色。石墨正好是 `--solid`（主按钮的填充色），
  于是"品牌标记"和"实心控件"是同一块墨。
  渐变只有上下 8% 的明度差（#24272E → #121417），是为了在 16px 下不像一块纯黑补丁；
  不跨色相，所以它读起来仍然是"一块墨"，不是"一个渐变按钮"。

为什么是 L：
  产品名是 CrispLogin，L 是名字里唯一的那个形状。字母做标记比抽象图形更容易记住，
  也更容易在 16px 下站住 —— 字母的比例是几百年的排版磨出来的，照着用就行。

为什么这样表达"隔离"：
  - L 的两条边是**墙**，不是装饰。墙的内侧围出一小块空间；
  - 那块空间里放着一个方块 —— 它是这个容器自己的东西（cookie、存储、出口）；
  - 方块和两条墙之间**处处等距**，谁也不挨着谁。那道等宽的缝就是隔离带本身；
  - 方块只有两个方向被挡住，另外两个方向是敞开的 —— 隔离不等于封锁，
    门是有的，只是不在这道墙上。

  方块的大小不是随手定的：它的右边缘正好落在横画的末端，下边缘离横画一道缝，
  左边缘离竖画同一道缝。三个边对齐同一个网格，看起来才像"放进去的"，
  而不是"随便摆的"。圆角按整块瓦片的比例走（0.225 : 1.0），读成"同一个容器的
  缩小版"，而不是一块几何体。

试过、都否掉的（每一版都渲到 16 / 32 / 48 / 128 逐张看过）：
  - 等臂的 L（竖横一样长）：读成方括号，加个方块就成了"G"或加载图标；
  - L 中间断开、上段浮着：16px 读成字母 i；
  - 横画被竖缝切成两段：读成"墙坏了"，不是"隔开了"；
  - 角里上下叠两块：16px 那道缝糊掉，读成一块；
  - L 里再套一个小 L（双墙）：16px 内圈只剩一个像素，糊成一根粗线；
  - 角里放一个小号 L（同一个形状的副本）：意思最准，但 16px 缩成一块糊斑，
    30px 又像"L₂"；宁可要一个读得清的方块；
  - 圆角方框沿对角线切成两个 L 对望：16px 读成"Q"/转圈图标；
  - 方块放 45° 菱形：16px 读成星星/闪一下；
  - 方块和笔画一样粗并贴满内角：整块变成实心，看不出缝；
  - 内角咬掉一个口子（外轮廓不动）：16px 完全看不出来。

尺寸：16px 下笔画和缝都会缩到 2 个像素出头，所以小尺寸把笔画和缝各加粗一档
（0.155→0.165 / 0.098→0.105），方块相应小一点，保证那道缝还剩 1.6px。
32px 以上用正常比例。

用 4x4 超采样做抗锯齿。
"""
import os
import struct
import sys
import zlib

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "icons")

# 字母 L 的比例：竖画明显长于横画，才读成 L 而不是方括号
CW, CH = 0.460, 0.640
W_BIG, GAP_BIG = 0.155, 0.098
W_SMALL, GAP_SMALL = 0.165, 0.105


def lerp(a, b, t):
    return a + (b - a) * t


def in_rrect(x, y, x0, y0, x1, y1, r):
    r = max(0.0, min(r, (x1 - x0) / 2, (y1 - y0) / 2))
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r + 1e-12


def inside_mark(x, y, size):
    small = size < 24
    w = W_SMALL if small else W_BIG
    gap = GAP_SMALL if small else GAP_BIG

    x0, y0 = (1 - CW) / 2, (1 - CH) / 2
    ix, iy = x0 + w, y0 + CH - w        # 内角

    # 竖画 + 横画 = 字母 L。两头圆、内角方，内角那一处方角正是方块要呼应的地方
    if in_rrect(x, y, x0, y0, ix, y0 + CH, w / 2):
        return True
    if in_rrect(x, y, x0, iy, x0 + CW, y0 + CH, w / 2):
        return True

    # 隔离带里的一块。右边缘对齐横画末端，和两条墙都隔一道缝。
    # 圆角按整块瓦片（0.225 / 1.0）的比例走 —— 读成"同一个容器的缩小版"，
    # 而不是一块随便摆的几何体。
    d = CW - w - gap
    return in_rrect(x, y, ix + gap, iy - gap - d, ix + gap + d, iy - gap, d * 0.225)


def render(size):
    ss = 4
    rows = []
    for py in range(size):
        row = []
        for px in range(size):
            acc_r = acc_g = acc_b = acc_a = 0.0
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    y = (py + (sy + 0.5) / ss) / size
                    if not in_rrect(x, y, 0, 0, 1, 1, 0.225):
                        continue
                    if inside_mark(x, y, size):
                        r, g, b, a = 255, 255, 255, 1.0
                    else:
                        # 石墨渐变：上 #24272E -> 下 #121417。
                        # 只动明度、不跨色相 —— 差 8% 是为了 16px 下不像纯黑补丁，
                        # 再大一点就会读成"渐变按钮"，而不是一块墨。
                        r, g, b, a = lerp(0x24, 0x12, y), lerp(0x27, 0x14, y), lerp(0x2E, 0x17, y), 1.0
                    acc_r += r
                    acc_g += g
                    acc_b += b
                    acc_a += a
            n = ss * ss
            if acc_a == 0:
                row.append((0, 0, 0, 0))
            else:
                cov = acc_a / n
                row.append(
                    (int(acc_r / acc_a), int(acc_g / acc_a), int(acc_b / acc_a), int(round(cov * 255)))
                )
        rows.append(row)
    return rows


def write_png(path, rows):
    h = len(rows)
    w = len(rows[0])
    raw = b""
    for row in rows:
        raw += b"\x00" + b"".join(struct.pack("BBBB", *px) for px in row)

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    blob = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as f:
        f.write(blob)


def over(dst, src):
    """src 叠在 dst 上（都是 0..255 的 RGBA）。"""
    sa = src[3] / 255
    if sa >= 1:
        return src
    if sa <= 0:
        return dst
    return (
        int(src[0] * sa + dst[0] * (1 - sa)),
        int(src[1] * sa + dst[1] * (1 - sa)),
        int(src[2] * sa + dst[2] * (1 - sa)),
        255,
    )


def sheet(path):
    """一张对照图：亮底一行、暗底一行，16/32/48/128 都用最近邻放大。

    为什么需要：图标改完只看 128px 那张等于没看 —— 真机上 90% 的时间它只有 16px。
    放大必须用最近邻，否则插值会把"16px 下缝糊没糊"这件事抹平，
    而糊没糊正是唯一要判断的东西。
    """
    zoom = [(16, 8), (32, 6), (48, 4), (128, 2)]
    pad, gap = 28, 26
    w = pad * 2 + sum(s * z for s, z in zoom) + gap * (len(zoom) - 1)
    row_h = max(s * z for s, z in zoom) + pad * 2
    h = row_h * 2

    bgs = [(0xF4, 0xF5, 0xF7), (0x1B, 0x1E, 0x23)]
    canvas = [[(0, 0, 0, 0)] * w for _ in range(h)]
    for r, bg in enumerate(bgs):
        for y in range(row_h):
            for x in range(w):
                canvas[r * row_h + y][x] = (*bg, 255)

    for r in range(2):
        x = pad
        for size, z in zoom:
            icon = render(size)
            top = r * row_h + (row_h - size * z) // 2
            for iy in range(size):
                for ix in range(size):
                    px = icon[iy][ix]
                    if px[3] == 0:
                        continue
                    for dy in range(z):
                        for dx in range(z):
                            ty, tx = top + iy * z + dy, x + ix * z + dx
                            canvas[ty][tx] = over(canvas[ty][tx], px)
            x += size * z + gap

    write_png(path, canvas)
    print("wrote", path)


def main():
    if "--sheet" in sys.argv:
        i = sys.argv.index("--sheet")
        out = sys.argv[i + 1] if i + 1 < len(sys.argv) else "/tmp/icon-sheet.png"
        sheet(out)
        return
    os.makedirs(OUT, exist_ok=True)
    for size in (16, 32, 48, 128):
        write_png(os.path.join(OUT, f"icon{size}.png"), render(size))
        print("wrote", os.path.join(OUT, f"icon{size}.png"))


if __name__ == "__main__":
    main()
