"""Build the v4 HD asset set (separate resource directory + versioned manifest).

Usage: python -I tools/build_assets.py
Outputs: assets/bg, assets/avatar, assets/objects, assets/manifest.js, assets/sources.json
Sources: Wikimedia Commons (dian, CC BY-SA 4.0, local 4096px original) and Unsplash (w=2560 / w=3840).
Downloaded files are untrusted data: they are only opened with PIL, never executed.
"""
import base64, hashlib, io, json, os, sys, time
import requests
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))          # .../web/avatar-preview/v4
PREVIEW = os.path.dirname(ROOT)                                              # .../web/avatar-preview
REPO = os.path.dirname(os.path.dirname(PREVIEW))                              # .../Computer_Version
PHOTOS = os.path.join(PREVIEW, 'photos')
OUT_BG = os.path.join(ROOT, 'assets', 'bg')
OUT_AV = os.path.join(ROOT, 'assets', 'avatar')
OUT_OBJ = os.path.join(ROOT, 'assets', 'objects')
for d in (OUT_BG, OUT_AV, OUT_OBJ):
    os.makedirs(d, exist_ok=True)

UNSPLASH = {
    'room': 'photo-1600210492486-724fe5c67fb0',
    'city': 'photo-1477959858617-67f85cf4f1df',
    'hills': 'photo-1470071459604-3b5ec3a7fe05',
    'night': 'photo-1475274047050-1d0c0975c63e',
    'lake': 'photo-1470770841072-f978cf4d019e',
    'sunset': 'photo-1472120435266-53107fd0c44a',
    'dawn': 'photo-1470252649378-9c29740c9fa8',
    'urban': 'photo-1519501025264-65ba15a82390',
    'forest': 'photo-1441974231531-c6227db76b6e',
    'rain': 'photo-1519692933481-e162a57d6721',
    'rainy': 'photo-1515694346937-94d85e41e6f0',
    'snow': 'photo-1478265409131-1f65c88f965c',
    'fog': 'photo-1448375240586-882707db888b',
}
SCENES = ['lake', 'room', 'rainy', 'urban', 'dian', 'forest', 'hills', 'fog', 'dawn', 'sunset', 'night', 'city', 'rain', 'snow']
S = requests.Session()
S.headers['User-Agent'] = 'psyche-live-asset-builder/1.0 (local demo build)'

def fetch_photo(scene, width=2560):
    if scene == 'dian':
        src = os.path.join(PHOTOS, 'dian.jpg')
        im = Image.open(src).convert('RGB')
        if im.width > width:
            im = im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)
        buf = io.BytesIO(); im.save(buf, 'JPEG', quality=86, optimize=True)
        return buf.getvalue(), im.size, 'local dian.jpg (Wikimedia Commons, CC BY-SA 4.0, 4096px original) resized to %dpx' % width
    pid = UNSPLASH[scene]
    url = 'https://images.unsplash.com/%s?w=%d&q=85&fm=jpg&fit=max' % (pid, width)
    last = None
    for attempt in range(3):
        try:
            r = S.get(url, timeout=60)
            r.raise_for_status()
            raw = r.content
            im = Image.open(io.BytesIO(raw)); im.load()
            return raw, im.size, 'https://images.unsplash.com/%s (Unsplash License) w=%d' % (pid, width)
        except Exception as e:
            last = e; time.sleep(2)
    raise RuntimeError('download failed for %s: %s' % (scene, last))

def save_versioned(folder, stem, ext, data):
    h = hashlib.sha1(data).hexdigest()[:8]
    name = '%s.%s.%s' % (stem, h, ext)
    with open(os.path.join(folder, name), 'wb') as f:
        f.write(data)
    return name, h

OUT_THUMB = os.path.join(ROOT, 'assets', 'thumbs')
os.makedirs(OUT_THUMB, exist_ok=True)
manifest = {'version': 1, 'bg': {}, 'thumbs': {}, 'avatar': {}, 'objects': {}, 'sources': []}
print('== backgrounds (target 2560px wide) ==')
for scene in SCENES:
    existing = [f for f in os.listdir(OUT_BG) if f.startswith(scene + '.') and f.endswith('.jpg')] if os.path.isdir(OUT_BG) else []
    if existing:
        data = open(os.path.join(OUT_BG, existing[0]), 'rb').read()
        im = Image.open(io.BytesIO(data)); size = im.size
        src = 'cached from previous build; see assets/sources.json'
    else:
        data, size, src = fetch_photo(scene, 2560)
    name, h = save_versioned(OUT_BG, scene, 'jpg', data)
    manifest['bg'][scene] = {'url': 'assets/bg/' + name, 'bytes': len(data), 'w': size[0], 'h': size[1], 'hash': h, 'format': 'jpeg'}
    manifest['sources'].append({'id': 'bg.' + scene, 'file': 'assets/bg/' + name, 'w': size[0], 'h': size[1], 'bytes': len(data), 'format': 'JPEG', 'source': src})
    im = Image.open(os.path.join(OUT_BG, name)).convert('RGB')
    tw = 320; th = max(1, round(im.height * tw / im.width))
    tim = im.resize((tw, th), Image.LANCZOS)
    buf = io.BytesIO(); tim.save(buf, 'WEBP', quality=72, method=4)
    tdata = buf.getvalue(); tname, thash = save_versioned(OUT_THUMB, scene, 'webp', tdata)
    manifest['thumbs'][scene] = {'url': 'assets/thumbs/' + tname, 'bytes': len(tdata), 'w': tw, 'h': th, 'hash': thash, 'format': 'webp'}
    manifest['sources'].append({'id': 'thumb.' + scene, 'file': 'assets/thumbs/' + tname, 'w': tw, 'h': th, 'bytes': len(tdata), 'format': 'WebP', 'source': 'thumbnail of bg.' + scene})
    print('bg', scene, size, len(data), 'thumb', tw, th, len(tdata))

print('== avatars ==')
for key, path in [('psyche', os.path.join(REPO, 'assets', 'avatar', 'psyche-v1', 'references', 'neutral.png')),
                  ('lin', os.path.join(PREVIEW, 'characters', 'lin.png')),
                  ('tang', os.path.join(PREVIEW, 'characters', 'tang.png'))]:
    im = Image.open(path).convert('RGBA')
    buf = io.BytesIO(); im.save(buf, 'WEBP', quality=90, method=5)
    data = buf.getvalue(); name, h = save_versioned(OUT_AV, key, 'webp', data)
    manifest['avatar'][key] = {'url': 'assets/avatar/' + name, 'bytes': len(data), 'w': im.width, 'h': im.height, 'hash': h, 'format': 'webp'}
    manifest['sources'].append({'id': 'avatar.' + key, 'file': 'assets/avatar/' + name, 'w': im.width, 'h': im.height, 'bytes': len(data), 'format': 'WebP alpha', 'source': 'project asset ' + os.path.relpath(path, REPO)})
    print('avatar', key, im.size, len(data))
# illustration characters (Avataaars SVG, project assets)
for key in ('he', 'yu', 'qiu'):
    path = os.path.join(PREVIEW, 'characters', key + '.svg')
    data = open(path, 'rb').read(); name, h = save_versioned(OUT_AV, key, 'svg', data)
    manifest['avatar'][key] = {'url': 'assets/avatar/' + name, 'bytes': len(data), 'w': 1120, 'h': 1120, 'hash': h, 'format': 'svg'}
    manifest['sources'].append({'id': 'avatar.' + key, 'file': 'assets/avatar/' + name, 'w': 1120, 'h': 1120, 'bytes': len(data), 'format': 'SVG (Avataaars, CC-BY / project asset)', 'source': 'project asset ' + os.path.relpath(path, REPO)})
    print('avatar', key, 'svg', len(data))

print('== objects ==')
def save_webp(stem, im, quality=88):
    buf = io.BytesIO(); im.save(buf, 'WEBP', quality=quality, method=5)
    data = buf.getvalue(); name, h = save_versioned(OUT_OBJ, stem, 'webp', data)
    manifest['objects'][stem] = {'url': 'assets/objects/' + name, 'bytes': len(data), 'w': im.width, 'h': im.height, 'hash': h, 'format': 'webp'}
    manifest['sources'].append({'id': 'object.' + stem, 'file': 'assets/objects/' + name, 'w': im.width, 'h': im.height, 'bytes': len(data), 'format': 'WebP alpha', 'source': 'project asset ' + stem})
    print('object', stem, im.size, len(data))

# cat: keep the exact 2:1 layout the warp shader expects
cat = Image.open(os.path.join(PREVIEW, 'kitten.png')).convert('RGBA')
if cat.width > 1280:
    cat = cat.resize((1280, round(cat.height * 1280 / cat.width)), Image.LANCZOS)
save_webp('cat', cat, 90)

# split room-decor.png into kettle / table / lantern
decor = Image.open(os.path.join(PREVIEW, 'room-decor.png')).convert('RGBA')
for stem, box in [('kettle', (14, 278, 680, 582)), ('table', (769, 85, 1403, 680)), ('lantern', (1507, 0, 2131, 639))]:
    crop = decor.crop(box)
    save_webp(stem, crop, 88)

# taxi cutout at 2x: download the 3840px-wide urban photo and cut the same polygon scaled 2.4x
try:
    raw, size, _ = fetch_photo('urban', 3840)
    big = Image.open(io.BytesIO(raw)).convert('RGBA')
    s = big.width / 1600.0
    ox, oy, cw, ch = 560, 1330, 240, 190
    poly = [(36,13),(160,11),(162,28),(202,32),(214,42),(228,58),(228,70),(212,72),(230,82),(234,110),(230,170),(215,182),(15,182),(10,110),(28,72),(14,70),(12,58),(30,55),(38,34),(39,26)]
    big_box = (round(ox * s), round(oy * s), round((ox + cw) * s), round((oy + ch) * s))
    crop = big.crop(big_box)
    mask = Image.new('L', (crop.width * 2, crop.height * 2), 0)
    sx = crop.width * 2 / cw; sy = crop.height * 2 / ch
    ImageDraw.Draw(mask).polygon([(x * sx, y * sy) for x, y in poly], fill=255)
    mask = mask.resize(crop.size, Image.LANCZOS).filter(ImageFilter.GaussianBlur(1.4))
    crop.putalpha(mask)
    save_webp('taxi', crop, 88)
except Exception as e:
    print('taxi 2x failed, fallback to local 1x:', e)
    taxi = Image.open(os.path.join(PHOTOS, 'urban-taxi.png')).convert('RGBA')
    save_webp('taxi', taxi, 90)

manifest_path = os.path.join(ROOT, 'assets', 'manifest.js')
with open(manifest_path, 'w', encoding='utf-8') as f:
    f.write('// Generated by tools/build_assets.py — versioned asset manifest\n')
    f.write('window.ASSET_MANIFEST = ' + json.dumps(manifest, ensure_ascii=False, indent=2) + ';\n')
with open(os.path.join(ROOT, 'assets', 'sources.json'), 'w', encoding='utf-8') as f:
    json.dump({'generated': time.strftime('%Y-%m-%d %H:%M:%S'), 'items': manifest['sources']}, f, ensure_ascii=False, indent=2)
total = sum(v.get('bytes', 0) for k in ('bg', 'thumbs', 'avatar', 'objects') for v in manifest[k].values())
print('manifest written:', manifest_path, 'total bytes', total)
