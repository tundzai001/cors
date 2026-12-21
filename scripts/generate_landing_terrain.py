"""Generate the landing illustration from synthetic contours, without map data."""
from pathlib import Path

import contourpy
import numpy as np

# A synthetic elevation field gives adjacent contours a shared geometry.
x = np.arange(0, 761, 5)
y = np.arange(0, 511, 5)
X, Y = np.meshgrid(x, y)
warped_x = X + 38 * np.sin(Y / 84) + 16 * np.sin((X + Y) / 53)
warped_y = Y + 19 * np.sin(X / 62) + 13 * np.sin((X - Y) / 46)
elevation = 9 * np.sin(X / 95 + Y / 68) + 4 * np.sin(X / 48 - Y / 39)
for cx, cy, rx, ry, height in [(465, 65, 215, 150, 110), (125, 395, 155, 125, 82), (765, 460, 155, 180, 67)]:
    elevation += height * np.exp(-(((warped_x - cx) / rx) ** 2 + ((warped_y - cy) / ry) ** 2))

contours = contourpy.contour_generator(x=x, y=y, z=elevation, fill_type="OuterOffset")
relief = []
for low, high, opacity in [(25, 48, .055), (48, 70, .10), (70, 90, .16), (90, 120, .23)]:
    polygons, offsets = contours.filled(low, high)
    for polygon, rings in zip(polygons, offsets):
        path = ""
        for start, end in zip(rings, rings[1:]):
            path += "M" + "L".join(f"{px:.1f},{py:.1f}" for px, py in polygon[start:end]) + "Z"
        relief.append(f'<path fill="#d39462" fill-rule="evenodd" opacity="{opacity}" d="{path}"/>')

paths = []
for level in range(6, 111, 4):
    for segment in contours.lines(level):
        coords = "L".join(f"{px:.1f},{py:.1f}" for px, py in segment)
        css_class = "index" if (level - 6) % 20 == 0 else "contour"
        paths.append(f'<path class="{css_class}" d="M{coords}"/>')

svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 510">
<defs>
  <radialGradient id="land" cx=".7" cy=".25" r=".85">
    <stop stop-color="#4b3629"/><stop offset=".58" stop-color="#28231f"/><stop offset="1" stop-color="#1c1b18"/>
  </radialGradient>
  <pattern id="grid" width="46" height="46" patternUnits="userSpaceOnUse">
    <path d="M46 0H0V46" fill="none" stroke="#f4dcc6" stroke-opacity=".09"/>
  </pattern>
</defs>
<style>
  .contour {{stroke:#c8a587;stroke-opacity:.32;stroke-width:.85}}
  .index {{stroke:#f5c99f;stroke-opacity:.47;stroke-width:1.2}}
</style>
<path fill="url(#land)" d="M0 0H760V510H0z"/>
<path fill="url(#grid)" d="M0 0H760V510H0z"/>
<g>{"".join(relief)}</g>
<g fill="none">{"".join(paths)}</g>
<g transform="translate(689 72)" fill="none" stroke="#e7c8aa" opacity=".58">
  <circle r="21"/><path d="M0-33V33M-33 0H33M0-14 6 7 0 3-6 7Z" fill="#e7c8aa"/>
</g>
</svg>
'''
target = Path(__file__).resolve().parents[1] / "cors_dashboard/frontend/img/landing-terrain.svg"
target.write_text(svg, encoding="utf-8")
