// Same photos as tools/build_assets.py. Local only. The base manifest remains
// sufficient for offline / reduced-data clients and for first paint.
// Source images.unsplash.com/<id>?w=4096&q=88&fm=jpg&fit=max.
// Dian uses the original, already attributed in assets/sources.json.
(() => {
  'use strict';
  const plates = {
    room: { url: 'assets/uhd/room.f4cce91b.jpg', width: 4000, height: 3000 }, // photo-1600210492486-724fe5c67fb0
    city: { url: 'assets/uhd/city.1b95c8be.jpg', width: 3465, height: 2131 }, // photo-1477959858617-67f85cf4f1df
    hills: { url: 'assets/uhd/hills.0ba8f3a3.jpg', width: 4096, height: 2440 }, // photo-1470071459604-3b5ec3a7fe05
    night: { url: 'assets/uhd/night.8335759e.jpg', width: 4096, height: 2727 }, // photo-1475274047050-1d0c0975c63e
    lake: { url: 'assets/uhd/lake.9638c55a.jpg', width: 4096, height: 2731 }, // photo-1470770841072-f978cf4d019e
    sunset: { url: 'assets/uhd/sunset.1cea7a07.jpg', width: 4096, height: 2731 }, // photo-1472120435266-53107fd0c44a
    dawn: { url: 'assets/uhd/dawn.7eb7184e.jpg', width: 4096, height: 2731 }, // photo-1470252649378-9c29740c9fa8
    urban: { url: 'assets/uhd/urban.09b90a4a.jpg', width: 4096, height: 5123 }, // photo-1519501025264-65ba15a82390
    rain: { url: 'assets/uhd/rain.c1c8c7f2.jpg', width: 4096, height: 2731 }, // photo-1519692933481-e162a57d6721
    rainy: { url: 'assets/uhd/rainy.cb13d6ab.jpg', width: 3200, height: 4800 }, // photo-1515694346937-94d85e41e6f0
    fog: { url: 'assets/uhd/fog.cbba1b3d.jpg', width: 4096, height: 2731 }, // photo-1448375240586-882707db888b
    dian: { url: '../photos/dian.jpg', width: 4096, height: 3072 }, // dian.jpg
  };
  // Only retain the active upgrade. A late decoder must never restore the
  // previous view or commit a scene twice (lighting, sounds, captions).
  function refiner(stage, present, create = () => new Image()) {
    let active, timer;
    function refine(width) {
      const job = active;
      if (!job || job.started || width < 1550 || navigator.connection?.saveData) return;
      job.started = true;
      timer = setTimeout(async () => {
        if (job !== active) return;
        const photo = create();
        photo.decoding = 'async';
        photo.src = job.plate.url;
        try {
          await photo.decode();
          if (job !== active) return;
          if (photo.naturalWidth !== job.plate.width || photo.naturalHeight !== job.plate.height)
            throw new Error('Unexpected background dimensions');
          present(photo);
          stage.dataset.imageWidth = String(photo.naturalWidth);
          stage.dataset.plate = 'detail';
        } catch {
          if (job === active) stage.dataset.plate = 'fallback';
        }
      }, 170);
    }
    function select(key, source, width) {
      clearTimeout(timer);
      stage.dataset.imageWidth = String(source.naturalWidth);
      stage.dataset.plate = 'base';
      const plate = plates[key];
      active = plate && plate.width > source.naturalWidth ? { plate, started: false } : null;
      refine(width);
    }
    return { select, refine };
  }
  // Sample the cover plane, including the 5% parallax margin. Particle
  // reductions affect neither the photo nor its drawing buffer.
  function raster(rect, dpr, source, limit) {
    const physical = Math.max(rect.width / 16, rect.height / 9) * Math.min(dpr || 1, 2);
    const target = Math.ceil(physical * 1.05 / 4) * 4;
    return Math.min(limit, Math.floor(source.naturalWidth / 16),
      Math.floor(source.naturalHeight / 9), Math.max(100, target));
  }
  const api = { refiner, raster, plates };
  if (typeof window !== 'undefined') window.PsycheWallpaper = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
