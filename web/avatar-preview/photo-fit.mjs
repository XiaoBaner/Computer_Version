// Local, single-frame reconstruction. Only the render rig lives past generation.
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

function matte(canvas,mask) {
  const ctx=canvas.getContext("2d");
  const frame=ctx.getImageData(0,0,canvas.width,canvas.height);
  const {data}=frame;
  const out=mask.getAsFloat32Array();
  // Only remove colour spill if all four corners indicate a uniform backdrop.
  const corners=[0,canvas.width-1,(canvas.height-1)*canvas.width,canvas.height*canvas.width-1];
  const flat=corners.every(i=>data[i*4+3]>250 && [0,1,2].every(c=>Math.abs(data[i*4+c]-data[c])<9));
  const background=data.slice(0,3);
  let visible=0;
  for (let i=0;i<canvas.height;i++) {
    const row=Math.floor(i*mask.height/canvas.height)*mask.width;
    for (let j=0;j<canvas.width;j++) {
      const alpha=4*(i*canvas.width+j)+3;
      const score=out[row+Math.floor(j*mask.width/canvas.width)];
      const t=Math.max(0,Math.min(1,(score-.26)/.51));
      let coverage=t*t*(3-2*t);
      if (flat && score<.93 && coverage>0) {
        const delta=Math.max(Math.abs(data[alpha-3]-background[0]),Math.abs(data[alpha-2]-background[1]),Math.abs(data[alpha-1]-background[2]));
        coverage*=Math.max(0,Math.min(1,(delta-5)/13));
      }
      data[alpha]=Math.round(data[alpha]*coverage);
      if (data[alpha]>128) visible++;
    }
  }
  if (visible<.025*canvas.width*canvas.height) throw Error("没有分离出人物，请选用背景简单的半身照。");
  ctx.putImageData(frame,0,0);
}

export async function analyze(canvas, signal, report) {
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
    const quality=qualityFromFace({points:p,width:canvas.width,height:canvas.height,faceCount:detected.length});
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
    try { matte(canvas,result.confidenceMasks[0]); } finally { result.close(); }
    report("正在连接眼神、表情和口型…");
    await new Promise(resolve=>requestAnimationFrame(resolve));
    signal.throwIfAborted();
    const rig=createPortrait(canvas,p,FaceLandmarker);
    const transparentAsset=canvas.toDataURL("image/png");
    rig.avatarMeta={
      avatarId:"local-photo-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,7),
      landmarks:{points:p,width:canvas.width,height:canvas.height},
      quality:quality.quality,
      qualityIssues:quality.issues,
      transparentAsset,
      sourceImage:transparentAsset,
      rigManifest:{type:"pr65-webgl2",version:1,canvas:{width:1086,height:1448}},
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
