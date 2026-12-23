"""Resolve Auto Base locations using the existing administrative boundary snapshot."""
import json
import math
from array import array
from functools import lru_cache
from pathlib import Path

DATA = Path(__file__).with_name('data')


def _pack_boundary_geometry(item):
    kind = item.get('type')
    if kind not in ('Polygon', 'MultiPolygon'):
        return item
    coordinates = item['coordinates']
    polygons = coordinates if kind == 'MultiPolygon' else [coordinates]
    item['coordinates'] = [
        [array('d', (value for x, y in ring for value in (x, y))) for ring in polygon]
        for polygon in polygons
    ]
    return item


@lru_cache(maxsize=1)
def _catalog():
    # Pack each geometry during decoding to release the nested lists immediately.
    text = (DATA / 'vietnam_provinces.geojson').read_text(encoding='utf-8')
    features = json.loads(text, object_hook=_pack_boundary_geometry)['features']
    return [(feature['properties'], feature['geometry']['coordinates']) for feature in features]


@lru_cache(maxsize=1)
def _projections():
    return json.loads((DATA / 'coordinate_provinces.json').read_text(encoding='utf-8'))


def _in_ring(x, y, ring):
    inside = False
    ax, ay = ring[-2], ring[-1]
    coordinates = iter(ring)
    for bx, by in zip(coordinates, coordinates):
        cross = (x - ax) * (by - ay) - (y - ay) * (bx - ax)
        if abs(cross) < 1e-12 and min(ax, bx) <= x <= max(ax, bx) and min(ay, by) <= y <= max(ay, by):
            return True
        if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax:
            inside = not inside
        ax, ay = bx, by
    return inside


def resolve_location(lat, lon, alt):
    if not all(math.isfinite(v) for v in (lat, lon, alt)) or abs(lat) > 90 or abs(lon) > 180:
        raise ValueError('LLH không hợp lệ')
    matches = []
    for province, polygons in _catalog():
        if any(_in_ring(lon, lat, polygon[0]) and not any(_in_ring(lon, lat, hole) for hole in polygon[1:]) for polygon in polygons):
            matches.append(province)
    result = {'input_coord':{'lat':lat, 'lon':lon, 'alt':alt}, 'source':'administrative_boundaries_34',
                  'province_code':None, 'province_name':None, 'projection_options':[], 'l0_deg':None, 'k0':None}
    if len(matches) != 1:
        result['state'] = 'boundary_ambiguous' if matches else 'outside_boundaries'
        return result
    province = matches[0]
    # The reference allows local provincial L0/k0 or RTCM 1025, not an inferred UTM zone.
    options = [{'region':p['name'], 'l0_deg':p['central_meridian'], 'k0':0.9999, 'zone_width_deg':3}
               for p in _projections() if p['current_code'] == province['code']]
    result.update(province_code=province['code'], province_name=province['fullName'], projection_options=options,
                  state='projection_ambiguous')
    meridians = {p['l0_deg'] for p in options}
    if len(meridians) == 1:
        result.update(state='resolved', l0_deg=meridians.pop(), k0=0.9999, zone_width_deg=3)
    return result
