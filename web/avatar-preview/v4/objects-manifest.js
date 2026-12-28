// Psyche Live v4 — 全场景对象 manifest（空间参数 + 命中区 + 发现文案）
// 坐标为 1600×900 舞台归一化值。anchor 是接触点/轴心，anchorMode: bottom(默认) | center | top。
// 每个对象都带 anchor / depth / surfaceId / restY / zIndex / occludes / hitArea / parallax。
window.OBJECT_MANIFEST_VERSION = 3;

window.SCENE_SURFACES = {
  room: {
    'armchair-seat':          { label: '白色扶手椅坐垫',        anchor: { x: .156, y: .766 }, plane: 'seat' },
    'floor-left':             { label: '左侧地板',              anchor: { x: .251, y: .876 }, plane: 'floor' },
    'tea-table-top':          { label: '边桌桌面（承托茶具）',  anchor: { x: .249, y: .733 }, plane: 'tabletop' },
    'lamp-console':           { label: '照片中的边柜台面',      anchor: { x: .310, y: .49 },  plane: 'console' },
    'right-side-table-top':   { label: '照片中右侧圆边桌桌面',  anchor: { x: .841, y: .872 }, plane: 'tabletop' },
    'wall-left':              { label: '左侧墙面',              anchor: { x: .225, y: .167 }, plane: 'wall' },
    'window-right':           { label: '右侧窗户挂点',          anchor: { x: .944, y: 0 },    plane: 'window' }
  },
  lake: {
    'chapel-window':          { label: '远处小教堂的窗',        anchor: { x: .834, y: .742 }, plane: 'facade' },
    'water-surface':          { label: '湖面水线',              anchor: { x: .150, y: .820 }, plane: 'water' },
    'shoreline-left':         { label: '左侧岸边浅水',          anchor: { x: .035, y: .845 }, plane: 'shore' }
  },
  dian: {
    'far-boat':               { label: '远处游船',              anchor: { x: .945, y: .600 }, plane: 'water' },
    'water-surface':          { label: '滇池水面（海鸥浮水处）', anchor: { x: .860, y: .690 }, plane: 'water' }
  },
  forest: {
    'sunlit-clearing':        { label: '林间受光树干',          anchor: { x: .270, y: .360 }, plane: 'midground' },
    'forest-floor-left':      { label: '小径左侧林地',          anchor: { x: .075, y: .845 }, plane: 'ground' },
    'forest-path':            { label: '林间小径路面',          anchor: { x: .140, y: .760 }, plane: 'ground' }
  },
  hills: {
    'sun-gap':                { label: '云缝中的太阳',          anchor: { x: .770, y: .360 }, plane: 'sky' },
    'ridge-cloud':            { label: '左侧山脊云带',          anchor: { x: .185, y: .400 }, plane: 'cloud' },
    'mountain-road':          { label: '右下盘山公路',          anchor: { x: .920, y: .855 }, plane: 'road' }
  },
  fog: {
    'fog-gap':                { label: '林间亮雾缺口',          anchor: { x: .710, y: .370 }, plane: 'mist' },
    'forest-floor-left':      { label: '左侧林地',              anchor: { x: .080, y: .850 }, plane: 'ground' },
    'foliage-branch':         { label: '中景枝叶',              anchor: { x: .215, y: .440 }, plane: 'midground' }
  },
  dawn: {
    'sun':                    { label: '地平线上的太阳',        anchor: { x: .265, y: .360 }, plane: 'sky' },
    'field-tree-left':        { label: '左侧坡上的小树',        anchor: { x: .160, y: .620 }, plane: 'ground' },
    'field-foreground-left':  { label: '左下前景野草',          anchor: { x: .060, y: .850 }, plane: 'ground' }
  },
  sunset: {
    'horizon-glow':           { label: '右下亮霞与地平线',      anchor: { x: .840, y: .780 }, plane: 'sky' },
    'field-foreground-left':  { label: '左下前景芦苇',          anchor: { x: .060, y: .954 }, plane: 'ground' },
    'tree-line-left':         { label: '左侧树梢剪影',          anchor: { x: .200, y: .820 }, plane: 'horizon' }
  },
  night: {
    'night-sky':              { label: '夜空',                  anchor: { x: .220, y: .260 }, plane: 'sky' },
    'meadow-lower':           { label: '下方草丛（萤火虫）',    anchor: { x: .200, y: .760 }, plane: 'ground' }
  },
  city: {
    'tower-top':              { label: '右侧高楼顶部',          anchor: { x: .929, y: .188 }, plane: 'skyline' },
    'highrise-facade':        { label: '右侧写字楼立面',        anchor: { x: .890, y: .731 }, plane: 'facade' }
  },
  urban: {
    'shopfront-right':        { label: '右侧橱窗立面',          anchor: { x: .930, y: .601 }, plane: 'facade' },
    'crossing-sign':          { label: '路口人行标志牌',        anchor: { x: .754, y: .621 }, plane: 'sign' },
    'right-lane':             { label: '右侧车道停靠点',        anchor: { x: .833, y: .751 }, plane: 'road' }
  },
  rainy: {
    'window-glass':           { label: '雨夜玻璃窗',            anchor: { x: .300, y: .450 }, plane: 'glass' },
    'bokeh-left':             { label: '左下霓虹光斑',          anchor: { x: .090, y: .620 }, plane: 'glass' }
  },
  rain: {
    'car-tail-lights':        { label: '雨中车辆尾灯',          anchor: { x: .795, y: .542 }, plane: 'road' },
    'left-sidewalk':          { label: '左侧人行道（蓝伞）',    anchor: { x: .060, y: .360 }, plane: 'sidewalk' },
    'wet-road':               { label: '左下湿路面',            anchor: { x: .180, y: .780 }, plane: 'road' }
  },
  snow: {
    'frost-pane':             { label: '结霜的玻璃',            anchor: { x: .300, y: .420 }, plane: 'glass' },
    'clear-pane':             { label: '右侧半透明玻璃',        anchor: { x: .780, y: .450 }, plane: 'glass' }
  }
};

const HOT = 'hotspot', OBJ_SPRITE = 'obj:';
window.SCENE_OBJECTS = {
  // ---------------------------------------------------------------- room
  room: [
    { id: 'room.curtain', scene: 'room', art: 'curtain', interactive: true, label: '窗边的窗帘', aria: '窗边的窗帘，点击让风吹动它', anchor: { x: .944, y: 0 }, anchorMode: 'top', size: { w: 180, h: 548 }, depth: .18, surfaceId: 'window-right', restY: 0, zIndex: 2, occludes: [], hitArea: { type: 'rect', x: .893, y: .10, w: .098, h: .52 }, parallax: { x: 2, y: 1 }, idle: 'sway', hover: 'lift', click: 'breeze', edgeGlow: '255,238,214', discoveryKey: 'room.curtain', toast: { title: '你发现了窗边的窗帘', body: '风从窗缝里进来，它轻轻摆了一下。' } },
    { id: 'room.memo', scene: 'room', art: 'memo', interactive: true, label: '墙上的便签', aria: '墙上的便签，点击展开', anchor: { x: .225, y: .167 }, anchorMode: 'center', size: { w: 78, h: 86 }, depth: .22, surfaceId: 'wall-left', restY: .167, zIndex: 6, occludes: [], hitArea: { type: 'ellipse', cx: .225, cy: .167, rx: .030, ry: .052 }, parallax: { x: 1, y: .6 }, idle: 'flutter', hover: 'lift', click: 'note', edgeGlow: '255,226,150', discoveryKey: 'room.memo', toast: { title: '你发现了墙上的便签', body: '上面写着一句话，点开看看。' } },
    { id: 'room.lamp', scene: 'room', art: HOT, interactive: true, label: '台灯', aria: '台灯，点击开关灯光', anchor: { x: .310, y: .432 }, anchorMode: 'center', size: { w: 140, h: 150 }, depth: .35, surfaceId: 'lamp-console', restY: .50, zIndex: 8, occludes: [], hitArea: { type: 'ellipse', cx: .310, cy: .432, rx: .040, ry: .072 }, parallax: { x: 1.5, y: 1 }, idle: 'light-breathe', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,212,140', discoveryKey: 'room.lamp', toast: { title: '你发现了沙发旁的台灯', body: '灯罩透出暖光，映亮了旁边的墙。' } },
    { id: 'room.cat', scene: 'room', art: 'cat', interactive: true, label: '睡在椅子上的小猫', aria: '睡在白色扶手椅上的小猫，点击摸摸它', asset: 'objects.cat', anchor: { x: .156, y: .766 }, anchorMode: 'bottom', size: { w: 280, h: 140 }, depth: .58, surfaceId: 'armchair-seat', restY: .766, zIndex: 12, occludes: ['room.armchair-front'], hitArea: { type: 'ellipse', cx: .156, cy: .698, rx: .088, ry: .080 }, parallax: { x: 2, y: 1 }, idle: 'breath+ear-twitch', hover: 'ear-turn', click: 'stretch', edgeGlow: '255,206,140', discoveryKey: 'room.cat', toast: { title: '你发现了窗边的小猫', body: '它的耳朵轻轻动了一下。' } },
    { id: 'room.side-table', scene: 'room', art: 'obj:table', interactive: false, label: '木质圆边桌', asset: 'objects.table', anchor: { x: .251, y: .876 }, anchorMode: 'bottom', size: { w: 160, h: 150 }, depth: .82, surfaceId: 'floor-left', restY: .876, zIndex: 18, occludes: ['room.armchair-front'], hitArea: null, parallax: { x: 3, y: 2 } },
    { id: 'room.kettle', scene: 'room', art: 'obj:kettle', interactive: false, label: '青瓷茶壶', asset: 'objects.kettle', anchor: { x: .236, y: .738 }, anchorMode: 'bottom', size: { w: 112, h: 51 }, depth: .84, surfaceId: 'tea-table-top', restY: .738, zIndex: 20, occludes: ['room.side-table'], hitArea: null, parallax: { x: 3, y: 2 } },
    { id: 'room.tea', scene: 'room', art: 'cup', interactive: true, label: '桌上的茶杯', aria: '桌上的茶杯，点击让热气更浓一些', anchor: { x: .279, y: .738 }, anchorMode: 'bottom', size: { w: 56, h: 54 }, depth: .86, surfaceId: 'tea-table-top', restY: .738, zIndex: 24, occludes: ['room.side-table', 'room.kettle'], hitArea: { type: 'ellipse', cx: .279, cy: .706, rx: .024, ry: .043 }, parallax: { x: 3, y: 2 }, idle: 'steam', hover: 'lift', click: 'steam-boost', edgeGlow: '255,232,190', discoveryKey: 'room.tea', toast: { title: '你发现了桌边的茶杯', body: '茶还温着，热气慢慢升起来。' } },
    { id: 'room.record', scene: 'room', art: 'turntable', interactive: true, label: '边桌上的音箱', aria: '边桌上的音箱，点击播放或停止', anchor: { x: .841, y: .877 }, anchorMode: 'bottom', size: { w: 152, h: 82 }, depth: .68, surfaceId: 'right-side-table-top', restY: .877, zIndex: 26, occludes: ['room.side-table-right'], hitArea: { type: 'rect', x: .789, y: .778, w: .105, h: .102 }, parallax: { x: 2.5, y: 1.5 }, idle: 'tonearm-rest', hover: 'halo', click: 'toggle-record', edgeGlow: '255,214,150', discoveryKey: 'room.record', toast: { title: '你发现了边桌上的音箱', body: '音箱和桌上的唱片机连在一起。' } }
  ],
  // ---------------------------------------------------------------- lake
  lake: [
    { id: 'lake.reeds', scene: 'lake', art: 'reeds', interactive: true, label: '岸边的芦苇', aria: '岸边的芦苇，点击让风吹过', anchor: { x: .035, y: .845 }, anchorMode: 'bottom', size: { w: 112, h: 152 }, depth: .9, surfaceId: 'shoreline-left', restY: .845, zIndex: 26, occludes: ['lake.water'], hitArea: { type: 'ellipse', cx: .04, cy: .78, rx: .04, ry: .075 }, parallax: { x: 3, y: 2 }, idle: 'reed-sway 6s', hover: 'lift', click: 'breeze', edgeGlow: '200,220,150', discoveryKey: 'lake.reeds', toast: { title: '你发现了岸边的芦苇', body: '风一吹，它们就低下了头。' } },
    { id: 'lake.boat', scene: 'lake', art: 'boat', interactive: true, label: '湖边的小船', aria: '停在湖边的小船，点击推它一下', anchor: { x: .150, y: .820 }, anchorMode: 'bottom', size: { w: 118, h: 54 }, depth: .84, surfaceId: 'water-surface', restY: .820, zIndex: 24, occludes: ['lake.water'], hitArea: { type: 'ellipse', cx: .150, cy: .795, rx: .046, ry: .048 }, parallax: { x: 2.5, y: 1.5 }, idle: 'bob 4.6s', hover: 'lift', click: 'boat', edgeGlow: '255,230,180', discoveryKey: 'lake.boat', toast: { title: '你发现了湖边的小船', body: '它随着水波轻轻晃了一下。' } },
    { id: 'lake.lamp', scene: 'lake', art: HOT, interactive: true, label: '小教堂的窗灯', aria: '小教堂的窗灯，点击开关', anchor: { x: .834, y: .742 }, anchorMode: 'center', size: { w: 110, h: 110 }, depth: .35, surfaceId: 'chapel-window', restY: .742, zIndex: 20, occludes: [], hitArea: { type: 'ellipse', cx: .834, cy: .742, rx: .04, ry: .066 }, parallax: { x: 1.5, y: 1 }, idle: 'none', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,206,130', discoveryKey: 'lake.lamp', toast: { title: '✦ 发现了湖畔小教堂的窗灯', body: '林间的窗子透出了暖光。' } }
  ],
  // ---------------------------------------------------------------- dian
  dian: [
    { id: 'dian.gulls', scene: 'dian', art: HOT, interactive: true, label: '水面上的海鸥', aria: '滇池水面上的海鸥，点击惊起它们', anchor: { x: .86, y: .69 }, anchorMode: 'center', size: { w: 200, h: 130 }, depth: .6, surfaceId: 'water-surface', restY: .74, zIndex: 16, occludes: [], hitArea: { type: 'ellipse', cx: .86, cy: .69, rx: .105, ry: .10 }, parallax: { x: 2, y: 1.2 }, idle: 'float', hover: 'halo', click: 'gulls', edgeGlow: '255,255,255', discoveryKey: 'dian.gulls', toast: { title: '你发现了滇池的海鸥', body: '你一动，它们就扑棱着翅膀散开了。' } },
    { id: 'dian.boat', scene: 'dian', art: HOT, interactive: true, label: '湖上的游船', aria: '湖上的游船，点击开关游船灯', anchor: { x: .945, y: .600 }, anchorMode: 'center', size: { w: 160, h: 76 }, depth: .4, surfaceId: 'far-boat', restY: .60, zIndex: 20, occludes: [], hitArea: { type: 'ellipse', cx: .945, cy: .60, rx: .05, ry: .042 }, parallax: { x: 1.5, y: 1 }, idle: 'bob', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,196,120', discoveryKey: 'dian.boat', toast: { title: '✦ 游船的灯亮了', body: '湖面又多了一点暖色。' } }
  ],
  // ---------------------------------------------------------------- forest
  forest: [
    { id: 'forest.ferns', scene: 'forest', art: 'ferns', interactive: true, label: '路边的蕨类', aria: '林间路边的蕨类，点击碰一碰', anchor: { x: .075, y: .845 }, anchorMode: 'bottom', size: { w: 150, h: 140 }, depth: .88, surfaceId: 'forest-floor-left', restY: .845, zIndex: 26, occludes: ['forest.path'], hitArea: { type: 'ellipse', cx: .075, cy: .785, rx: .05, ry: .075 }, parallax: { x: 2.5, y: 1.5 }, idle: 'fern-sway 5.8s', hover: 'lift', click: 'breeze', edgeGlow: '190,220,140', discoveryKey: 'forest.ferns', toast: { title: '你发现了路边的蕨类', body: '叶片轻轻抖了一下，像在回应你。' } },
    { id: 'forest.leaves', scene: 'forest', art: HOT, interactive: true, label: '小径上的落叶', aria: '小径上的落叶，点击卷起一阵风', anchor: { x: .14, y: .72 }, anchorMode: 'center', size: { w: 170, h: 120 }, depth: .5, surfaceId: 'forest-path', restY: .76, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .14, cy: .72, rx: .08, ry: .06 }, parallax: { x: 2, y: 1 }, idle: 'rest', hover: 'halo', click: 'leaf-swirl', edgeGlow: '230,205,130', discoveryKey: 'forest.leaves', toast: { title: '你发现了小径上的落叶', body: '一阵风卷起了几片叶子。' } },
    { id: 'forest.light', scene: 'forest', art: HOT, interactive: true, label: '林间的光斑', aria: '林间树干上的光斑，点击让光更亮', anchor: { x: .27, y: .36 }, anchorMode: 'center', size: { w: 180, h: 180 }, depth: .35, surfaceId: 'sunlit-clearing', restY: .42, zIndex: 20, occludes: [], hitArea: { type: 'ellipse', cx: .27, cy: .36, rx: .055, ry: .09 }, parallax: { x: 1.5, y: 1 }, idle: 'light-breathe', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,214,140', discoveryKey: 'forest.light', toast: { title: '✦ 林间的光斑亮了', body: '金子一样的光落在了树干上。' } }
  ],
  // ---------------------------------------------------------------- hills
  hills: [
    { id: 'hills.cloud', scene: 'hills', art: 'mist', interactive: true, label: '山脊上的流云', aria: '山脊上的流云，点击让风吹动它', anchor: { x: .185, y: .40 }, anchorMode: 'center', size: { w: 330, h: 112 }, depth: .3, surfaceId: 'ridge-cloud', restY: .44, zIndex: 8, occludes: [], hitArea: { type: 'ellipse', cx: .185, cy: .40, rx: .10, ry: .07 }, parallax: { x: 3, y: 1.2 }, idle: 'mist-drift 14s', hover: 'lift', click: 'breeze-mist', edgeGlow: '235,242,248', discoveryKey: 'hills.cloud', toast: { title: '你发现了山脊上的流云', body: '风推着云，慢慢越过山脊。' } },
    { id: 'hills.car', scene: 'hills', art: HOT, interactive: true, label: '山间的公路', aria: '右下角的盘山公路，点击让车灯驶过', anchor: { x: .92, y: .815 }, anchorMode: 'center', size: { w: 130, h: 70 }, depth: .7, surfaceId: 'mountain-road', restY: .86, zIndex: 16, occludes: [], hitArea: { type: 'ellipse', cx: .92, cy: .815, rx: .055, ry: .038 }, parallax: { x: 1.5, y: 1 }, idle: 'car-light-auto', hover: 'halo', click: 'hill-car', edgeGlow: '255,220,150', discoveryKey: 'hills.car', toast: { title: '你发现了山间的公路', body: '一辆车的灯沿着山路慢慢滑下去。' } },
    { id: 'hills.sun', scene: 'hills', art: HOT, interactive: true, label: '云缝里的阳光', aria: '云缝里的阳光，点击让光更亮', anchor: { x: .77, y: .36 }, anchorMode: 'center', size: { w: 190, h: 170 }, depth: .25, surfaceId: 'sun-gap', restY: .36, zIndex: 18, occludes: [], hitArea: { type: 'ellipse', cx: .77, cy: .36, rx: .06, ry: .10 }, parallax: { x: 1.5, y: 1 }, idle: 'light-breathe', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,200,110', discoveryKey: 'hills.sun', toast: { title: '✦ 云缝里的阳光亮了', body: '光落在山脊上，云还在走。' } }
  ],
  // ---------------------------------------------------------------- fog
  fog: [
    { id: 'fog.ferns', scene: 'fog', art: 'ferns', interactive: true, label: '雾里的蕨叶', aria: '雾里的蕨叶，点击碰一碰', anchor: { x: .08, y: .85 }, anchorMode: 'bottom', size: { w: 160, h: 150 }, depth: .9, surfaceId: 'forest-floor-left', restY: .85, zIndex: 26, occludes: ['fog.floor'], hitArea: { type: 'ellipse', cx: .08, cy: .79, rx: .055, ry: .075 }, parallax: { x: 2.5, y: 1.5 }, idle: 'fern-sway 5.8s', hover: 'lift', click: 'breeze', edgeGlow: '180,220,190', discoveryKey: 'fog.ferns', toast: { title: '你发现了雾里的蕨叶', body: '雾气顺着叶尖散开了一点。' } },
    { id: 'fog.dew', scene: 'fog', art: HOT, interactive: true, label: '叶尖的露水', aria: '林间枝叶上的露水，点击碰落它', anchor: { x: .215, y: .44 }, anchorMode: 'center', size: { w: 100, h: 100 }, depth: .45, surfaceId: 'foliage-branch', restY: .44, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .215, cy: .44, rx: .035, ry: .055 }, parallax: { x: 1.5, y: 1 }, idle: 'glint', hover: 'halo', click: 'dew', edgeGlow: '220,245,235', discoveryKey: 'fog.dew', toast: { title: '你发现了叶尖的露水', body: '露珠晃了晃，落进了雾里。' } },
    { id: 'fog.light', scene: 'fog', art: HOT, interactive: true, label: '雾里的亮口', aria: '雾林深处的亮口，点击让光透出来', anchor: { x: .71, y: .37 }, anchorMode: 'center', size: { w: 200, h: 220 }, depth: .3, surfaceId: 'fog-gap', restY: .37, zIndex: 18, occludes: [], hitArea: { type: 'ellipse', cx: .71, cy: .37, rx: .07, ry: .12 }, parallax: { x: 1.5, y: 1 }, idle: 'light-breathe', hover: 'halo', click: 'toggle-lamp', edgeGlow: '232,244,232', discoveryKey: 'fog.light', toast: { title: '✦ 雾里透出一点光', body: '雾慢慢散开了一条缝。' } }
  ],
  // ---------------------------------------------------------------- dawn
  dawn: [
    { id: 'dawn.grass', scene: 'dawn', art: 'reeds', interactive: true, label: '挂霜的野草', aria: '晨光里的野草，点击碰一碰', anchor: { x: .06, y: .85 }, anchorMode: 'bottom', size: { w: 104, h: 134 }, depth: .9, surfaceId: 'field-foreground-left', restY: .85, zIndex: 26, occludes: ['dawn.field'], hitArea: { type: 'ellipse', cx: .065, cy: .79, rx: .04, ry: .07 }, parallax: { x: 2.5, y: 1.5 }, idle: 'reed-sway 6s', hover: 'lift', click: 'breeze', edgeGlow: '255,220,150', discoveryKey: 'dawn.grass', toast: { title: '你发现了挂霜的野草', body: '草叶上的霜轻轻颤了一下。' } },
    { id: 'dawn.tree', scene: 'dawn', art: HOT, interactive: true, label: '田野边的树', aria: '左边坡上的小树，点击惊起树上的鸟', anchor: { x: .16, y: .62 }, anchorMode: 'center', size: { w: 140, h: 180 }, depth: .5, surfaceId: 'field-tree-left', restY: .66, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .16, cy: .60, rx: .045, ry: .075 }, parallax: { x: 2, y: 1 }, idle: 'sway', hover: 'halo', click: 'tree-birds', edgeGlow: '255,220,150', discoveryKey: 'dawn.tree', toast: { title: '你发现了田野边的树', body: '树上的鸟被惊起，飞进了晨光里。' } },
    { id: 'dawn.sun', scene: 'dawn', art: HOT, interactive: true, label: '山脊上的晨光', aria: '山脊上的太阳，点击让晨光更暖', anchor: { x: .265, y: .36 }, anchorMode: 'center', size: { w: 180, h: 180 }, depth: .25, surfaceId: 'sun', restY: .36, zIndex: 18, occludes: [], hitArea: { type: 'ellipse', cx: .265, cy: .36, rx: .055, ry: .09 }, parallax: { x: 1.5, y: 1 }, idle: 'light-breathe', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,190,100', discoveryKey: 'dawn.sun', toast: { title: '✦ 晨光漫过了山脊', body: '雾被染成了金色。' } }
  ],
  // ---------------------------------------------------------------- sunset
  sunset: [
    { id: 'sunset.reeds', scene: 'sunset', art: 'reeds-dark', interactive: true, label: '晚风里的芦苇', aria: '前景的芦苇剪影，点击让晚风吹过', anchor: { x: .06, y: .954 }, anchorMode: 'bottom', size: { w: 132, h: 152 }, depth: .9, surfaceId: 'field-foreground-left', restY: .954, zIndex: 26, occludes: ['sunset.sky'], hitArea: { type: 'ellipse', cx: .065, cy: .875, rx: .05, ry: .075 }, parallax: { x: 2.5, y: 1.5 }, idle: 'reed-sway 6.5s', hover: 'lift', click: 'breeze', edgeGlow: '255,170,110', discoveryKey: 'sunset.reeds', toast: { title: '你发现了晚风里的芦苇', body: '它们朝落日的方向弯了弯腰。' } },
    { id: 'sunset.trees', scene: 'sunset', art: HOT, interactive: true, label: '树梢上的飞鸟', aria: '左侧树梢，点击惊起飞鸟', anchor: { x: .20, y: .82 }, anchorMode: 'center', size: { w: 180, h: 110 }, depth: .55, surfaceId: 'tree-line-left', restY: .82, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .20, cy: .82, rx: .07, ry: .055 }, parallax: { x: 2, y: 1 }, idle: 'silhouette', hover: 'halo', click: 'tree-birds', edgeGlow: '255,150,100', discoveryKey: 'sunset.trees', toast: { title: '你发现了树梢上的飞鸟', body: '鸟群从树梢飞起来，掠过晚霞。' } },
    { id: 'sunset.glow', scene: 'sunset', art: HOT, interactive: true, label: '天边的晚霞', aria: '右下方的晚霞，点击让晚霞更浓', anchor: { x: .84, y: .78 }, anchorMode: 'center', size: { w: 220, h: 150 }, depth: .25, surfaceId: 'horizon-glow', restY: .78, zIndex: 18, occludes: [], hitArea: { type: 'ellipse', cx: .84, cy: .78, rx: .07, ry: .12 }, parallax: { x: 1.5, y: 1 }, idle: 'light-breathe', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,140,80', discoveryKey: 'sunset.glow', toast: { title: '✦ 晚霞更浓了一些', body: '天边像被谁点了一盏灯。' } }
  ],
  // ---------------------------------------------------------------- night
  night: [
    { id: 'night.fireflies', scene: 'night', art: HOT, interactive: true, label: '草丛里的萤火虫', aria: '下方草丛的萤火虫，点击让它们亮起来', anchor: { x: .20, y: .70 }, anchorMode: 'center', size: { w: 190, h: 120 }, depth: .7, surfaceId: 'meadow-lower', restY: .76, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .20, cy: .70, rx: .08, ry: .06 }, parallax: { x: 2, y: 1.2 }, idle: 'fireflies', hover: 'halo', click: 'fireflies', edgeGlow: '255,230,150', discoveryKey: 'night.fireflies', toast: { title: '你发现了草丛里的萤火虫', body: '它们亮了一下，又慢慢暗下去。' } },
    { id: 'night.star', scene: 'night', art: HOT, interactive: true, label: '夜空与流星', aria: '夜空，点击唤来流星', anchor: { x: .22, y: .26 }, anchorMode: 'center', size: { w: 130, h: 130 }, depth: .1, surfaceId: 'night-sky', restY: .26, zIndex: 10, occludes: [], hitArea: { type: 'ellipse', cx: .22, cy: .26, rx: .05, ry: .085 }, parallax: { x: 1, y: .8 }, idle: 'twinkle', hover: 'halo', click: 'meteor', edgeGlow: '220,230,255', discoveryKey: 'night.star', toast: { title: '✦ 一颗流星划过夜空', body: '快许个愿吧。' } }
  ],
  // ---------------------------------------------------------------- city
  city: [
    { id: 'city.windows', scene: 'city', art: HOT, interactive: true, label: '写字楼的窗灯', aria: '右侧写字楼，点击开关窗灯', anchor: { x: .890, y: .731 }, anchorMode: 'center', size: { w: 150, h: 180 }, depth: .65, surfaceId: 'highrise-facade', restY: .731, zIndex: 16, occludes: [], hitArea: { type: 'rect', x: .846, y: .633, w: .094, h: .20 }, parallax: { x: 2, y: 1.2 }, idle: 'glint', hover: 'halo', click: 'city-windows', edgeGlow: '255,220,160', discoveryKey: 'city.windows', toast: { title: '你发现了亮着灯的写字楼', body: '几扇窗陆续亮了起来。' } },
    { id: 'city.tower', scene: 'city', art: HOT, interactive: true, label: '高楼的顶部', aria: '右侧高楼顶部，点击开关楼顶灯', anchor: { x: .929, y: .188 }, anchorMode: 'center', size: { w: 128, h: 128 }, depth: .3, surfaceId: 'tower-top', restY: .188, zIndex: 20, occludes: [], hitArea: { type: 'ellipse', cx: .929, cy: .188, rx: .040, ry: .071 }, parallax: { x: 1.5, y: 1 }, idle: 'beacon', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,204,140', discoveryKey: 'city.tower', toast: { title: '✦ 高楼的灯亮了', body: '城市又多了一点暖色。' } }
  ],
  // ---------------------------------------------------------------- urban
  urban: [
    { id: 'urban.sign', scene: 'urban', art: HOT, interactive: true, label: '路口的人行标志牌', aria: '路口的人行标志牌，点击让它亮起琥珀灯', anchor: { x: .754, y: .621 }, anchorMode: 'center', size: { w: 100, h: 100 }, depth: .5, surfaceId: 'crossing-sign', restY: .621, zIndex: 16, occludes: [], hitArea: { type: 'ellipse', cx: .754, cy: .621, rx: .03, ry: .045 }, parallax: { x: 1.5, y: 1 }, idle: 'sign-snow', hover: 'halo', click: 'sign', edgeGlow: '255,200,90', discoveryKey: 'urban.sign', toast: { title: '你发现了路口的标志牌', body: '琥珀色的灯在雪里闪了两下。' } },
    { id: 'urban.taxi', scene: 'urban', art: HOT, interactive: true, label: '路边的出租车', aria: '右侧车道停靠的出租车，点击让下一辆进站', anchor: { x: .833, y: .751 }, anchorMode: 'center', size: { w: 250, h: 200 }, depth: .7, surfaceId: 'right-lane', restY: .84, zIndex: 22, occludes: [], hitArea: { type: 'rect', x: .76, y: .66, w: .142, h: .195 }, parallax: { x: 2, y: 1.2 }, idle: 'taxi-loop', hover: 'halo', click: 'taxi', edgeGlow: '255,210,150', discoveryKey: 'urban.taxi', toast: { title: '你发现了路边的出租车', body: '它亮起转向灯，下一辆的灯从街角出现了。' } },
    { id: 'urban.shop', scene: 'urban', art: HOT, interactive: true, label: '街角的橱窗', aria: '街角的橱窗，点击开关橱窗灯', anchor: { x: .930, y: .601 }, anchorMode: 'center', size: { w: 168, h: 148 }, depth: .4, surfaceId: 'shopfront-right', restY: .601, zIndex: 12, occludes: [], hitArea: { type: 'ellipse', cx: .930, cy: .601, rx: .0525, ry: .082 }, parallax: { x: 1.5, y: 1 }, idle: 'shop-glow', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,180,100', discoveryKey: 'urban.shop', toast: { title: '✦ 发现了街角的橱窗', body: '橱窗的灯亮着，雪落得很轻。' } }
  ],
  // ---------------------------------------------------------------- rainy
  rainy: [
    { id: 'rainy.bokeh', scene: 'rainy', art: HOT, interactive: true, label: '窗外的霓虹', aria: '左下角的霓虹光斑，点击让光斑呼吸', anchor: { x: .09, y: .62 }, anchorMode: 'center', size: { w: 160, h: 160 }, depth: .4, surfaceId: 'bokeh-left', restY: .62, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .09, cy: .62, rx: .065, ry: .09 }, parallax: { x: 1.5, y: 1 }, idle: 'bokeh-breath', hover: 'halo', click: 'bokeh', edgeGlow: '255,160,180', discoveryKey: 'rainy.bokeh', toast: { title: '你发现了窗外的霓虹', body: '光斑随着雨声一呼一吸。' } },
    { id: 'rainy.glass', scene: 'rainy', art: HOT, interactive: true, label: '雨夜的玻璃窗', aria: '雨夜的玻璃窗，点击留下水痕', anchor: { x: .30, y: .45 }, anchorMode: 'center', size: { w: 270, h: 300 }, depth: .35, surfaceId: 'window-glass', restY: .45, zIndex: 12, occludes: [], hitArea: { type: 'ellipse', cx: .30, cy: .45, rx: .085, ry: .15 }, parallax: { x: 1.5, y: 1 }, idle: 'rain-drip', hover: 'reflect', click: 'glass-ripple', edgeGlow: '210,235,255', discoveryKey: 'rainy.glass', toast: { title: '✦ 发现了窗上的雨滴', body: '点一下玻璃，雨滴会顺着往下走。' } }
  ],
  // ---------------------------------------------------------------- rain
  rain: [
    { id: 'rain.umbrella', scene: 'rain', art: HOT, interactive: true, label: '路人的雨伞', aria: '左侧路人的蓝伞，点击抖落雨水', anchor: { x: .06, y: .36 }, anchorMode: 'center', size: { w: 160, h: 190 }, depth: .55, surfaceId: 'left-sidewalk', restY: .46, zIndex: 16, occludes: [], hitArea: { type: 'ellipse', cx: .06, cy: .36, rx: .05, ry: .095 }, parallax: { x: 2, y: 1.2 }, idle: 'rain', hover: 'halo', click: 'umbrella', edgeGlow: '170,200,255', discoveryKey: 'rain.umbrella', toast: { title: '你发现了路人的雨伞', body: '雨滴沿着伞边落下来了。' } },
    { id: 'rain.puddle', scene: 'rain', art: HOT, interactive: true, label: '路边的积水', aria: '左下的湿路面，点击踩一下水', anchor: { x: .18, y: .78 }, anchorMode: 'center', size: { w: 180, h: 90 }, depth: .8, surfaceId: 'wet-road', restY: .80, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .18, cy: .78, rx: .08, ry: .05 }, parallax: { x: 2, y: 1 }, idle: 'rain-ripple', hover: 'halo', click: 'puddle', edgeGlow: '255,190,130', discoveryKey: 'rain.puddle', toast: { title: '你发现了路边的积水', body: '雨点落进去，灯影碎成了一片。' } },
    { id: 'rain.car', scene: 'rain', art: HOT, interactive: true, label: '雨中车的尾灯', aria: '雨中车辆尾灯，点击让车灯更亮', anchor: { x: .795, y: .542 }, anchorMode: 'center', size: { w: 306, h: 158 }, depth: .6, surfaceId: 'car-tail-lights', restY: .542, zIndex: 20, occludes: [], hitArea: { type: 'ellipse', cx: .795, cy: .542, rx: .096, ry: .088 }, parallax: { x: 1.5, y: 1 }, idle: 'brake-glow', hover: 'halo', click: 'toggle-lamp', edgeGlow: '255,130,70', discoveryKey: 'rain.car', toast: { title: '✦ 车灯在雨里亮了起来', body: '雨水把红色拉成了一条街的光。' } }
  ],
  // ---------------------------------------------------------------- snow
  snow: [
    { id: 'snow.frost', scene: 'snow', art: HOT, interactive: true, label: '窗上的霜花', aria: '窗上的霜花，点击让冰晶亮起来', anchor: { x: .30, y: .42 }, anchorMode: 'center', size: { w: 300, h: 300 }, depth: .35, surfaceId: 'frost-pane', restY: .42, zIndex: 14, occludes: [], hitArea: { type: 'ellipse', cx: .30, cy: .42, rx: .085, ry: .15 }, parallax: { x: 1.5, y: 1 }, idle: 'frost-glint', hover: 'halo', click: 'frost', edgeGlow: '210,236,255', discoveryKey: 'snow.frost', toast: { title: '✦ 霜花亮了一下', body: '冰晶在光里闪了闪。' } },
    { id: 'snow.pane', scene: 'snow', art: HOT, interactive: true, label: '起雾的玻璃', aria: '右侧半透明玻璃，点击哈一口气', anchor: { x: .78, y: .45 }, anchorMode: 'center', size: { w: 210, h: 330 }, depth: .3, surfaceId: 'clear-pane', restY: .45, zIndex: 12, occludes: [], hitArea: { type: 'ellipse', cx: .78, cy: .45, rx: .07, ry: .18 }, parallax: { x: 1.5, y: 1 }, idle: 'frost-glint', hover: 'halo', click: 'breath', edgeGlow: '220,240,255', discoveryKey: 'snow.pane', toast: { title: '你发现了起雾的玻璃', body: '你在窗上哈了一口气，雾慢慢晕开。' } }
  ]
};

// Three extra discovery hotspots beyond the 40 interactive objects.
window.SCENE_HOTSPOTS = {
  lake: { discoveryKey: 'lake.water', label: '湖面' },
  dian: { discoveryKey: 'dian.water', label: '滇池水面' },
  urban: { discoveryKey: 'urban.snow', label: '路边积雪' }
};
