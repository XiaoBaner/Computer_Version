// Fractions measured on the original 1536×1024 transparent desk artwork.
// The seam between cup and turntable is at 650px. Keep each cut edge
// outside the viewport, and stop at the wooden lip, above the drawers.
const seam = 650 / 1536;
const tableEdge = 506 / 1024;
const bounds = {
  memo:     [.056, .177, .168, .250],
  tea:      [.236, .222, .181, .216],
  record:   [.430, .010, .324, .432],
  envelope: [.767, .198, .193, .238],
};

// Keep the taller turntable on the side opposite the boat, foreground
// foliage, mountain road, traffic or room's full-size animated player.
const recordRight = new Set(['lake','forest','fog','dawn','sunset','night','rain','rainy']);
const indoor = new Set(['room','snow','rainy']);
const city = new Set(['urban','city','rain']);

export function composeForeground(scene, width, height) {
  const flip = recordRight.has(scene);
  // The central dock is at most 1120px wide. Include a margin for the
  // glass border and focus ring. Scale the artwork and hit areas together.
  const available = Math.max(0, (width - 1120) / 2 - 20);
  const preferred = indoor.has(scene) ? 448 : city.has(scene) ? 404 : 366;
  const w = Math.min(preferred, available / (1 - seam));
  const h = w * 1024 / 1536;
  const y = height - h * tableEdge;
  const norm = (x, y, w, h) => ({ x:x/width, y:y/height, w:w/width, h:h/height });
  const surfaces = [], items = [];
  for (const record of [true, false]) {
    const left = record !== flip;
    const side = left ? 'left' : 'right';
    const kept = (record ? 1 - seam : seam) * w;
    const x = left ? kept - w : width - kept;
    const art = norm(x, y, w, h);
    const top = y + .325 * h;
    surfaces.push({ side, art, ...norm(left ? 0 : width-kept, top, kept, height-top) });
    for (const key of record ? ['record','envelope'] : ['memo','tea']) {
      const [u,v,a,b] = bounds[key];
      items.push({ key, side, ...norm(x+(flip ? 1-u-a : u)*w, y+v*h, a*w, b*h) });
    }
  }
  return { flip, surfaces, items };
}

const place = (element, box) => {
  Object.assign(element.style, {
    left:box.x*100+'%', top:box.y*100+'%', width:box.w*100+'%', height:box.h*100+'%',
  });
};

export function bindForeground(stage) {
  const layer = stage?.querySelector('#desk-layer');
  const source = layer?.querySelector('.desk-art');
  if (!source || layer.dataset.composed) return;
  const art = [source, source.cloneNode(false)];
  layer.prepend(art[1]);
  layer.dataset.composed = 'true';
  layer.setAttribute('aria-label', '两侧桌面物件');
  function layout() {
    const width = stage.clientWidth, height = stage.clientHeight;
    if (!width || !height || stage.classList.contains('mobile')) {
      stage.sceneComposition = null;
      return;
    }
    const model = composeForeground(stage.dataset.scene, width, height);
    stage.sceneComposition = model;
    layer.dataset.flip = String(model.flip);
    model.surfaces.forEach((s, i) => place(art[i], s.art));
    for (const item of model.items) {
      const button = layer.querySelector('[data-desk="' + item.key + '"]');
      if (!button) continue;
      button.dataset.edge = item.side;
      place(button, item);
    }
  }
  // The four original buttons retain their handlers and discovery identifiers.
  new MutationObserver(layout).observe(stage, { attributes:true, attributeFilter:['data-scene'] });
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(layout).observe(stage);
  else window.addEventListener('resize', layout);
  layout();
}

if (typeof document !== 'undefined') bindForeground(document.getElementById('stage'));
