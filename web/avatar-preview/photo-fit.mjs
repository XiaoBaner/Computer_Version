import { refineMatte, finishPortrait, MATTE_REVISION } from "./portrait-matte.mjs";
import { preparePortrait } from "./portrait-prep.mjs";
// Local, single-frame reconstruction. The V4 controller stores the prepared cutout.
import { createPortrait } from "./portrait-rig.mjs";
import { qualityFromFace } from "./v4/avatar-contract.mjs";

export function validateFace(faces, width, height) {
  if (!faces.length) throw Error("没看清脸部，请换一张清晰、光线均匀的正面照。");
  if (faces.length !== 1) throw Error("发现多张人脸，请换一张单人照。");
  const p = faces[0].slice(0,468).map(({x,y,z})=>[x*width,y*height,-z*width]);
  if (p.length !== 468 || p.some(v=>!v.every(Number.isFinite))) throw Error("五官定位失败，请换一张照片。");
  const d = (a,b)=>Math.hypot(p[a][0]-p[b][0],p[a][1]-p[b][1]);
  const w=d(234,454), h=d(10,152);
  if (w<96 || h<112 || [10,152,234,454].some(i=>
    p[i][0]<0 || p[i][0]>=width || p[i][1]<0 || p[i][1]>=height)) {
    throw Error("请用更清晰的近照，保留完整的额头和下巴。");
  }
  if (Math.abs(d(1,234)-d(1,454))/w>.18 || h/w<.89 || h/w>1.7 ||
      Math.abs(p[33][1]-p[263][1])>w*.16) throw Error("请使用平视镜头、脸部朝前的照片。");
  if (d(159,145)<w*.023 || d(386,374)<w*.023 || d(13,14)>d(61,291)*.2)
    throw Error("请选择双眼睁开、嘴唇自然合拢的照片，方便生成眨眼和说话动作。");
  return p;
}

// Inference uses a compact copy. Sample the original bitmap for the texture,
// at most 4 MP and 3072 px on the long edge to bound working memory.
export function textureSize(width,height) {
  const k=Math.min(1,3072/Math.max(width,height),Math.sqrt(4000000/(width*height)));
  return [Math.floor(width*k),Math.floor(height*k)];
}

function buildTexture(canvas,bitmap,p,mask) {
  const ctx=canvas.getContext("2d");
  if(bitmap && (bitmap.width!==canvas.width || bitmap.height!==canvas.height)){
    const [w,h]=textureSize(bitmap.width,bitmap.height);
    const sx=w/canvas.width, sy=h/canvas.height;
    canvas.width=w;canvas.height=h;
    ctx.imageSmoothingQuality="high";
    ctx.drawImage(bitmap,0,0,w,h);
    for(const v of p){v[0]*=sx;v[1]*=sy;v[2]*=sx;}
  }
  const {width,height}=canvas;
  const frame=ctx.getImageData(0,0,width,height);
  const scale=Math.hypot(p[454][0]-p[234][0],p[454][1]-p[234][1]);
  refineMatte(frame.data,width,height,mask,scale);
  ctx.putImageData(frame,0,0);
}

export async function analyze(canvas, signal, report, bitmap) {
  const root=new URL("./forge/models/",import.meta.url);
  // 渲染器需要页面级 WebGL 2；先检查，避免模型加载后才在 createPortrait 报错。
  const probe=document.createElement("canvas").getContext("webgl2");
  if (!probe) throw Error("当前设备需要开启浏览器硬件加速才能显示动态数字人。");
  probe.getExtension("WEBGL_lose_context")?.loseContext();
  let detector,segmenter,loading=true;
  try {
    const {FilesetResolver,FaceLandmarker,ImageSegmenter}=await import("./forge/models/vision_bundle.mjs");
    const files=await FilesetResolver.forVisionTasks(new URL("wasm",root).href);
    const options=file=>({baseOptions:{modelAssetPath:new URL(file,root).href,delegate:"CPU"},runningMode:"IMAGE"});
    signal.throwIfAborted();
    detector=await FaceLandmarker.createFromOptions(files,{...options("face_landmarker.task"),numFaces:2});
    signal.throwIfAborted();
    loading=false;
    const detected=detector.detect(canvas).faceLandmarks;
    const p=validateFace(detected,canvas.width,canvas.height);
    detector.close();
    detector=null;
    report("正在分离发丝和肩部…");
    loading=true;
    segmenter=await ImageSegmenter.createFromOptions(files,{
      ...options("selfie_segmenter.tflite"),outputConfidenceMasks:true,outputCategoryMask:false,
    });
    signal.throwIfAborted();
    loading=false;
    const result=segmenter.segment(canvas);
    try { buildTexture(canvas,bitmap,p,result.confidenceMasks[0]); } finally { result.close(); }
    segmenter.close();
    segmenter=null;
    const quality=qualityFromFace({points:p,width:canvas.width,height:canvas.height,faceCount:detected.length});
    const faceWidth=Math.hypot(p[454][0]-p[234][0],p[454][1]-p[234][1]);
    if(faceWidth<250)quality.issues.push("人脸在原图中较小，建议使用更清晰的正面近照");
    report("正在校正角度、清理轮廓和增强面部细节…");
    await new Promise(resolve=>requestAnimationFrame(resolve));
    signal.throwIfAborted();
    preparePortrait(canvas,p);
    finishPortrait(canvas,p);
    report("正在连接眼神、表情和口型…");
    await new Promise(resolve=>requestAnimationFrame(resolve));
    signal.throwIfAborted();
    const transparentAsset=canvas.toDataURL("image/png");
    const rig=createPortrait(canvas,p,FaceLandmarker);
    rig.avatarMeta={
      avatarId:"local-photo-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,7),
      landmarks:{points:p,width:canvas.width,height:canvas.height},
      quality:quality.quality,
      qualityIssues:quality.issues,
      transparentAsset,
      sourceImage:transparentAsset,
      rigManifest:{type:"pr65-webgl2",version:1,prepared:true,matteRevision:MATTE_REVISION,canvas:{width:rig.dimensions[0],height:rig.dimensions[1]}},
    };
    return rig;
  } catch (error) {
    signal.throwIfAborted();
    if (loading) throw Error("本机的人像模型没有初始化成功。请刷新重试；如仍失败，请检查浏览器硬件加速、网络连接，或由部署者运行 python tools/setup_photo_fit.py 后刷新。");
    throw error;
  } finally {
    detector?.close();
    segmenter?.close();
  }
}
