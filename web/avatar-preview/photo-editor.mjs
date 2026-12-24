export function animateLips(c, image, center, mid, radius, arc, opening) {
  const depth = Math.ceil(radius * .82);
  for (let x = -radius; x < radius; x += 2) {
    const gap = Math.round((1 - (x / radius) ** 2) * radius * .29 * opening);
    if (gap < 1) continue;
    const left = center + x;
    const y = Math.round(mid - arc * (x/radius)**2);
    c.fillStyle = "#522d2d";
    c.fillRect(left, y, 2, gap);
    if (gap > 6) {
      c.fillStyle = "#ad6261";
      c.fillRect(left, y + Math.floor(gap * .77), 2, Math.ceil(gap * .23));
    }
    c.drawImage(image, left, y, 2, depth, left, y + gap, 2, depth - gap);
  }
}


export function bindPhotoEditor(trigger, apply) {
  const el = id => document.getElementById(id);
  const dialog = el("portrait-dialog"), pick = el("pick-image"), input = el("portrait-input");
  const message = el("photo-progress"), error = el("photo-error");
  let request;
  function reset() {
    request?.abort();
    request = null;
    input.value = "";
    error.hidden = true;
    pick.disabled = false;
    message.hidden = true;
    pick.textContent = "选择照片并生成";
  }
  trigger.addEventListener("click", () => { reset(); dialog.showModal(); pick.focus(); });
  el("crop-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel",reset);
  dialog.addEventListener("close",()=>{ if (!dialog.open) reset(); });
  window.addEventListener("pagehide", () => { dialog.close(); reset(); });
  pick.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file=input.files?.[0];
    if (!file || pick.disabled || !dialog.open) return;
    reset();
    const {signal}=request=new AbortController();
    const canvas=document.createElement("canvas");
    const report=text=>{
      if (!signal.aborted) {
        message.hidden=false;
        message.textContent=text;
      }
    };
    pick.disabled=true;
    pick.textContent="正在生成…";
    let image, portrait;
    try {
      if (!["image/jpeg","image/png","image/webp"].includes(file.type) || file.size>8*1024*1024)
        throw Error("请选择不超过 8 MB 的 JPG、PNG 或 WebP 图片。");
      report("正在定位五官…");
      try { image=await createImageBitmap(file); }
      catch { throw Error("无法解码这张图片，请重新导出或选择其他照片。"); }
      signal.throwIfAborted();
      if (Math.min(image.width,image.height)<128 || image.width*image.height>24e6)
        throw Error("请选用短边至少 128 像素、不超过 2400 万像素的照片。");
      const scale=Math.min(1,1600/Math.max(image.width,image.height));
      canvas.width=Math.round(image.width*scale);
      canvas.height=Math.round(image.height*scale);
      canvas.getContext("2d",{willReadFrequently:true}).drawImage(image,0,0,canvas.width,canvas.height);
      image.close();
      image=null;
      const { analyze } = await import("./photo-fit.mjs");
      signal.throwIfAborted();
      portrait=await analyze(canvas,signal,report);
      if (signal.aborted || !dialog.open) return;
      await apply(portrait);
      portrait=null;
      dialog.close();
    } catch (err) {
      if (signal.aborted || !dialog.open) return;
      reset();
      error.textContent=/[一-鿿]/.test(err.message)?err.message:"暂时无法生成，请检查本机模型和浏览器硬件加速。";
      error.hidden=false;
      pick.textContent="重新选择照片";
    } finally {
      portrait?.dispose();
      image?.close();
      canvas.width=canvas.height=1;
    }
  });
}
