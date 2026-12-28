"""Generate the Patient Odds Desk avatar: a calm odds curve approaching 1."""
from PIL import Image, ImageDraw

S = 512
img = Image.new("RGB", (S, S), (16, 32, 48))
d = ImageDraw.Draw(img)
# grid
for i in range(1, 4):
    y = S * i // 4
    d.line([(48, y), (S - 48, y)], fill=(38, 64, 88), width=2)
# dashed certainty line near the top
for x in range(48, S - 48, 28):
    d.line([(x, 96), (x + 16, 96)], fill=(240, 200, 90), width=4)
# smooth rising odds curve (logistic-like), sampled points
import math

pts = []
for i in range(101):
    t = i / 100
    p = 1 / (1 + math.exp(-(t * 7 - 3.2)))
    x = 56 + t * (S - 112)
    y = S - 80 - p * (S - 190)
    pts.append((x, y))
d.line(pts, fill=(90, 210, 160), width=12, joint="curve")
for x, y in pts[::20]:
    d.ellipse([x - 11, y - 11, x + 11, y + 11], fill=(240, 200, 90))
img.save("assets/avatar.png")
print("wrote assets/avatar.png")
