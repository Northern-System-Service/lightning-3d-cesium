"use strict";

const DATA_DIR = "./data/lma/NALMA_210612_181000/";

async function fetchData(path) {
  let response;
  try {
    response = await fetch(path);
  } catch (error) {
    throw new Error(`${path} を取得できませんでした。`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(`${path} を取得できませんでした (HTTP ${response.status})。`);
  }
  return response;
}

// 色の段階。t は 0 から 1。新しさは 0 が最新、高度は 0 が地表。
const AGE_STOPS = [
  { t: 0.0, rgb: [255, 255, 220] },
  { t: 0.25, rgb: [255, 196, 64] },
  { t: 0.6, rgb: [232, 72, 72] },
  { t: 1.0, rgb: [110, 40, 150] },
];
const ALT_STOPS = [
  { t: 0.0, rgb: [60, 90, 255] },
  { t: 0.25, rgb: [40, 200, 230] },
  { t: 0.45, rgb: [60, 220, 90] },
  { t: 0.65, rgb: [250, 230, 60] },
  { t: 0.85, rgb: [250, 140, 40] },
  { t: 1.0, rgb: [240, 50, 50] },
];
const ALT_COLOR_MAX_M = 16000;
const RULER_KM = [0, 5, 10, 15, 20];
const SKY_BRIGHTNESS_SHIFT = -0.8;
// 結ぶ相手は、この秒数より前に現れた点からは選ばない (別の雷とつながらないようにするため)
const LINK_MAX_AGE_S = 0.5;
// 格子番号を一つの数値の鍵にするための値。番号は -GRID_OFFSET から GRID_OFFSET の範囲に収まる。
const GRID_OFFSET = 2048;
const GRID_SPAN = GRID_OFFSET * 2;
const VIEWS = {
  oblique: { heading: 0, pitch: -25, range: 90000, height: 0 },
  top: { heading: 0, pitch: -90, range: 230000, height: 0 },
  side: { heading: 0, pitch: -2, range: 170000, height: 8000 },
};

const viewer = new Cesium.Viewer("cesiumContainer", {
  baseLayer: new Cesium.ImageryLayer(
    new Cesium.OpenStreetMapImageryProvider({
      url: "https://tile.openstreetmap.org/",
      credit: "© OpenStreetMap contributors",
    }),
    { brightness: 0.35, saturation: 0.3 },
  ),
  animation: false,
  timeline: false,
  baseLayerPicker: false,
  geocoder: false,
  homeButton: false,
  sceneModePicker: false,
  navigationHelpButton: false,
  fullscreenButton: false,
  infoBox: false,
  selectionIndicator: false,
});
// 点が目立つよう、大気は残したまま空と遠景を夜のように暗くする
viewer.scene.skyAtmosphere.brightnessShift = SKY_BRIGHTNESS_SHIFT;
viewer.scene.globe.atmosphereBrightnessShift = SKY_BRIGHTNESS_SHIFT;

const state = {
  meta: null,
  times: null,
  chi2: null,
  stations: null,
  positions: null,
  altitudes: null,
  shaders: [],
  pointModel: null,
  lines: null,
  linesBuilding: false,
  linesDirty: true,
  modelMatrix: null,
  target: null,
  time: 0,
  playing: false,
  lastFrame: 0,
  perSecond: null,
  filteredTotal: 0,
  stationEntities: [],
  rulerEntities: [],
};

const $ = (id) => document.getElementById(id);

function rampCss(stops) {
  return `linear-gradient(to right, ${stops.map((s) => `rgb(${s.rgb.join(",")}) ${s.t * 100}%`).join(", ")})`;
}

function rampGlsl(name, stops) {
  const vec = (s) => `vec3(${s.rgb.map((v) => (v / 255).toFixed(4)).join(", ")})`;
  const lines = [`vec3 ${name}(float x) {`, `  vec3 c = ${vec(stops[0])};`];
  for (let i = 1; i < stops.length; i += 1) {
    const t0 = stops[i - 1].t.toFixed(4);
    const span = (stops[i].t - stops[i - 1].t).toFixed(4);
    lines.push(`  c = mix(c, ${vec(stops[i])}, clamp((x - ${t0}) / ${span}, 0.0, 1.0));`);
  }
  lines.push("  return c;", "}");
  return lines.join("\n");
}

// 点・光・線の層で共通の uniform。シェーダーごとに別のオブジェクトを渡す。
function createUniforms() {
  return {
    u_time: { type: Cesium.UniformType.FLOAT, value: state.time },
    u_window: { type: Cesium.UniformType.FLOAT, value: windowLength() },
    u_duration: { type: Cesium.UniformType.FLOAT, value: state.meta.seconds },
    u_showAll: { type: Cesium.UniformType.BOOL, value: $("showAll").checked },
    u_maxChi2: { type: Cesium.UniformType.FLOAT, value: Number($("chi2").value) },
    u_minStations: { type: Cesium.UniformType.FLOAT, value: Number($("minStations").value) },
    u_colorByAltitude: { type: Cesium.UniformType.BOOL, value: colorByAltitude() },
    u_pointSize: { type: Cesium.UniformType.FLOAT, value: Number($("pointSize").value) },
    u_glowDuration: { type: Cesium.UniformType.FLOAT, value: Number($("glowDuration").value) },
    u_glowStrength: { type: Cesium.UniformType.FLOAT, value: Number($("glowStrength").value) },
  };
}

const QUALITY_GLSL = `
  bool passesQuality(VertexInput vsInput) {
    return vsInput.attributes.chi2 <= u_maxChi2 && vsInput.attributes.stations >= u_minStations;
  }
`;

// 表示する時間内なら新しさ (0 が最新、1 が最も古い) を、範囲外なら -1 を返す
const WINDOW_GLSL = `
  float windowAge(float t) {
    if (u_showAll) {
      return 1.0 - t / u_duration;
    }
    if (t > u_time || t < u_time - u_window) {
      return -1.0;
    }
    return (u_time - t) / u_window;
  }
`;

// 現れてから u_glowDuration 秒以内なら 1 から 0 へ下がる光の強さを、それ以外は 0 を返す
const GLOW_GLSL = `
  float glowLevel(float t) {
    float since = u_time - t;
    if (u_showAll || u_glowDuration <= 0.0 || since < 0.0 || since >= u_glowDuration) {
      return 0.0;
    }
    return 1.0 - since / u_glowDuration;
  }
`;

const GLOW_COLOR_GLSL = "vec3(1.0, 0.97, 0.88)";

const COLOR_GLSL = `
  ${rampGlsl("ageColor", AGE_STOPS)}
  ${rampGlsl("altColor", ALT_STOPS)}
  vec3 sourceColor(float age, float alt) {
    return u_colorByAltitude ? altColor(alt / ${ALT_COLOR_MAX_M.toFixed(1)}) : ageColor(age);
  }
`;

function createPointShader() {
  return new Cesium.CustomShader({
    lightingModel: Cesium.LightingModel.UNLIT,
    translucencyMode: Cesium.CustomShaderTranslucencyMode.OPAQUE,
    uniforms: createUniforms(),
    varyings: {
      v_visible: Cesium.VaryingType.FLOAT,
      v_age: Cesium.VaryingType.FLOAT,
    },
    vertexShaderText: `
      ${QUALITY_GLSL}
      ${WINDOW_GLSL}
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_age = windowAge(vsInput.attributes.time);
        v_visible = passesQuality(vsInput) && v_age >= 0.0 ? 1.0 : 0.0;
        vsOutput.pointSize = v_visible > 0.5 ? u_pointSize : 1.0;
      }
    `,
    fragmentShaderText: `
      ${COLOR_GLSL}
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec2 p = gl_PointCoord - vec2(0.5);
        if (v_visible < 0.5 || dot(p, p) > 0.25) {
          discard;
        }
        material.diffuse = sourceColor(v_age, fsInput.attributes.alt);
      }
    `,
  });
}

// 現れてから u_glowDuration 秒以内の点に、大きく広がって薄れていく光を重ねる
function createGlowShader() {
  return new Cesium.CustomShader({
    lightingModel: Cesium.LightingModel.UNLIT,
    translucencyMode: Cesium.CustomShaderTranslucencyMode.TRANSLUCENT,
    uniforms: createUniforms(),
    varyings: {
      v_glow: Cesium.VaryingType.FLOAT,
    },
    vertexShaderText: `
      ${QUALITY_GLSL}
      ${GLOW_GLSL}
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_glow = passesQuality(vsInput) ? glowLevel(vsInput.attributes.time) : 0.0;
        vsOutput.pointSize = v_glow > 0.0 ? u_pointSize * (1.0 + 2.0 * u_glowStrength * v_glow) : 1.0;
      }
    `,
    fragmentShaderText: `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
        if (v_glow <= 0.0 || d > 1.0) {
          discard;
        }
        float falloff = (1.0 - d) * (1.0 - d);
        material.diffuse = ${GLOW_COLOR_GLSL};
        material.alpha = clamp(v_glow * falloff * 0.4 * u_glowStrength, 0.0, 1.0);
      }
    `,
  });
}

// 推定した放電路の線。線の両端は子の点の時刻を持つので、子の点が現れた時に線が現れる。
// 線は品質条件を満たす点だけから作るため、ここでは品質の判定をしない。
function createLineShader() {
  return new Cesium.CustomShader({
    lightingModel: Cesium.LightingModel.UNLIT,
    translucencyMode: Cesium.CustomShaderTranslucencyMode.OPAQUE,
    uniforms: createUniforms(),
    varyings: {
      v_visible: Cesium.VaryingType.FLOAT,
      v_age: Cesium.VaryingType.FLOAT,
      v_glow: Cesium.VaryingType.FLOAT,
    },
    vertexShaderText: `
      ${WINDOW_GLSL}
      ${GLOW_GLSL}
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_age = windowAge(vsInput.attributes.time);
        v_visible = v_age >= 0.0 ? 1.0 : 0.0;
        v_glow = glowLevel(vsInput.attributes.time);
      }
    `,
    fragmentShaderText: `
      ${COLOR_GLSL}
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        if (v_visible < 0.5) {
          discard;
        }
        material.diffuse = mix(sourceColor(v_age, fsInput.attributes.alt), ${GLOW_COLOR_GLSL}, v_glow);
      }
    `,
  });
}

function setUniform(name, value) {
  for (const shader of state.shaders) shader.setUniform(name, value);
  if (state.lines) state.lines.shader.setUniform(name, value);
}

// メモリ上の glb は Blob の URL にして読み込む。Cesium は glb をこの URL ごとにキャッシュするため、
// 中身の違う glb には別の URL を作る (gltf オプションで直接渡すと、別の glb でも同じものとして扱われる)。
function createGlbUrl(glbBytes) {
  return URL.createObjectURL(new Blob([glbBytes], { type: "model/gltf-binary" }));
}

function loadModel(url, shader) {
  return Cesium.Model.fromGltfAsync({
    url,
    modelMatrix: state.modelMatrix,
    upAxis: Cesium.Axis.Z,
    forwardAxis: Cesium.Axis.X,
    customShader: shader,
  });
}

function parseGlb(buffer) {
  const view = new DataView(buffer);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)));
  const binOffset = 20 + jsonLength + 8;
  const attributes = json.meshes[0].primitives[0].attributes;
  const read = (name) => {
    const accessor = json.accessors[attributes[name]];
    const bufferView = json.bufferViews[accessor.bufferView];
    const components = accessor.type === "VEC3" ? 3 : 1;
    return new Float32Array(buffer, binOffset + bufferView.byteOffset, accessor.count * components);
  };
  return { read };
}

// 点が品質条件を満たすかどうかを返す関数を作る。シェーダーの判定と同じ条件にする。
function qualityTest() {
  const maxChi2 = Number($("chi2").value);
  const minStations = Number($("minStations").value);
  return (i) => state.chi2[i] <= maxChi2 && state.stations[i] >= minStations;
}

// 品質条件を満たす各点を、LINK_MAX_AGE_S 秒以内に先に現れた点のうち、
// maxDistance (m) 以内で最も近い点と結ぶ。近い点の検索は一辺 maxDistance の格子で行う。
function buildLinks(maxDistance) {
  const { times, positions } = state;
  const passes = qualityTest();
  const grid = new Map();
  const cellKey = (cx, cy, cz) => ((cx + GRID_OFFSET) * GRID_SPAN + (cy + GRID_OFFSET)) * GRID_SPAN + cz + GRID_OFFSET;
  const children = [];
  const parents = [];
  let unlinked = 0;

  for (let i = 0; i < times.length; i += 1) {
    if (!passes(i)) continue;
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const cx = Math.floor(x / maxDistance);
    const cy = Math.floor(y / maxDistance);
    const cz = Math.floor(z / maxDistance);
    const oldest = times[i] - LINK_MAX_AGE_S;
    let best = -1;
    let bestDistance2 = maxDistance * maxDistance;

    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const cell = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
          if (!cell) continue;
          // 各格子の点は時刻順に入っているので、古くなった点を先頭から捨てる
          while (cell.length > 0 && times[cell[0]] < oldest) cell.shift();
          for (const j of cell) {
            const ex = positions[j * 3] - x;
            const ey = positions[j * 3 + 1] - y;
            const ez = positions[j * 3 + 2] - z;
            const distance2 = ex * ex + ey * ey + ez * ez;
            if (distance2 <= bestDistance2) {
              best = j;
              bestDistance2 = distance2;
            }
          }
        }
      }
    }

    if (best >= 0) {
      children.push(i);
      parents.push(best);
    } else {
      unlinked += 1;
    }
    const key = cellKey(cx, cy, cz);
    const cell = grid.get(key);
    if (cell) cell.push(i);
    else grid.set(key, [i]);
  }
  return { children, parents, unlinked };
}

// float32 の頂点属性だけを持つ glb を作る
function writeGlb(mode, attributes) {
  const names = Object.keys(attributes);
  const count = attributes.POSITION.length / 3;
  const accessors = [];
  const bufferViews = [];
  let byteLength = 0;
  names.forEach((name, index) => {
    const values = attributes[name];
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: values.byteLength, target: 34962 });
    const accessor = { bufferView: index, componentType: 5126, count, type: name === "POSITION" ? "VEC3" : "SCALAR" };
    if (name === "POSITION") {
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < values.length; i += 1) {
        const axis = i % 3;
        if (values[i] < min[axis]) min[axis] = values[i];
        if (values[i] > max[axis]) max[axis] = values[i];
      }
      accessor.min = min;
      accessor.max = max;
    }
    accessors.push(accessor);
    byteLength += values.byteLength;
  });

  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: Object.fromEntries(names.map((name, i) => [name, i])), mode }] }],
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
  };
  let json = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPadded = new Uint8Array(Math.ceil(json.length / 4) * 4).fill(0x20);
  jsonPadded.set(json);
  json = jsonPadded;

  const total = 12 + 8 + json.length + 8 + byteLength;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  // 0x46546c67 は "glTF"、0x4e4f534a は "JSON"、0x004e4942 は "BIN" を表すチャンクの識別子
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.set(json, 20);
  view.setUint32(20 + json.length, byteLength, true);
  view.setUint32(24 + json.length, 0x004e4942, true);
  let offset = 28 + json.length;
  for (const name of names) {
    bytes.set(new Uint8Array(attributes[name].buffer, attributes[name].byteOffset, attributes[name].byteLength), offset);
    offset += attributes[name].byteLength;
  }
  return bytes;
}

// 結んだ点の組から、線分ごとに2頂点を持つ LINES の glb を作る
function createLinesGlb(links) {
  const { positions, times, altitudes } = state;
  const segments = links.children.length;
  const linePositions = new Float32Array(segments * 6);
  const lineTimes = new Float32Array(segments * 2);
  const lineAltitudes = new Float32Array(segments * 2);
  for (let k = 0; k < segments; k += 1) {
    const ends = [links.parents[k], links.children[k]];
    ends.forEach((index, end) => {
      const v = k * 2 + end;
      linePositions.set(positions.subarray(index * 3, index * 3 + 3), v * 3);
      lineTimes[v] = times[links.children[k]];
      lineAltitudes[v] = altitudes[index];
    });
  }
  return writeGlb(1, { POSITION: linePositions, _TIME: lineTimes, _ALT: lineAltitudes });
}

function lowerBound(values, x) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(values, x) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function computeFilteredCounts() {
  const perSecond = new Uint32Array(state.meta.seconds);
  const passes = qualityTest();
  let total = 0;
  for (let i = 0; i < state.times.length; i += 1) {
    if (passes(i)) {
      perSecond[Math.floor(state.times[i])] += 1;
      total += 1;
    }
  }
  state.perSecond = perSecond;
  state.filteredTotal = total;
}

function windowLength() {
  return Number($("window").value);
}

function countVisible() {
  if ($("showAll").checked) return state.filteredTotal;
  const lo = lowerBound(state.times, state.time - windowLength());
  const hi = upperBound(state.times, state.time);
  const passes = qualityTest();
  let count = 0;
  for (let i = lo; i < hi; i += 1) {
    if (passes(i)) count += 1;
  }
  return count;
}

function formatUtc(offsetSeconds) {
  const date = new Date(Date.parse(state.meta.start_utc) + offsetSeconds * 1000);
  return date.toISOString().slice(11, 23);
}

function drawTimeline() {
  const canvas = $("timeline");
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth * ratio;
  const height = canvas.clientHeight * ratio;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, width, height);

  const seconds = state.meta.seconds;
  const max = Math.max(1, ...state.perSecond);
  ctx.fillStyle = "rgba(156, 203, 234, 0.85)";
  for (let s = 0; s < seconds; s += 1) {
    const x0 = (s / seconds) * width;
    const barHeight = (state.perSecond[s] / max) * (height - 2);
    ctx.fillRect(x0, height - barHeight, Math.max(1, width / seconds), barHeight);
  }

  if ($("showAll").checked) return;
  const x = (state.time / seconds) * width;
  const w = Math.max(2 * ratio, (windowLength() / seconds) * width);
  ctx.fillStyle = "rgba(242, 201, 76, 0.35)";
  ctx.fillRect(x - w, 0, w, height);
  ctx.fillStyle = "#f2c94c";
  ctx.fillRect(x - ratio, 0, 2 * ratio, height);
}

function updateView() {
  setUniform("u_time", state.time);
  setUniform("u_window", windowLength());
  setUniform("u_showAll", $("showAll").checked);
  setUniform("u_maxChi2", Number($("chi2").value));
  setUniform("u_minStations", Number($("minStations").value));
  setUniform("u_pointSize", Number($("pointSize").value));
  setUniform("u_glowDuration", Number($("glowDuration").value));
  setUniform("u_glowStrength", Number($("glowStrength").value));

  $("time").value = state.time;
  $("timeLabel").textContent = $("showAll").checked ? "10分間すべて" : formatUtc(state.time);
  $("chi2Label").textContent = `${Number($("chi2").value).toFixed(1)} 以下`;
  $("minStationsLabel").textContent = `${$("minStations").value} 局以上`;
  $("pointSizeLabel").textContent = `${$("pointSize").value} px`;
  $("glowStrengthLabel").textContent = Number($("glowStrength").value).toFixed(1);
  $("linkDistanceLabel").textContent = `${Number($("linkDistance").value).toFixed(1)} km`;
  $("count").textContent =
    `表示中 ${countVisible().toLocaleString("ja-JP")} 点 (品質条件を満たす点は全体で ` +
    `${state.filteredTotal.toLocaleString("ja-JP")} / ${state.times.length.toLocaleString("ja-JP")} 点)`;
  drawTimeline();
  updateClouds(state.time);
}

function colorByAltitude() {
  return document.querySelector('input[name="colorMode"]:checked').value === "1";
}

function layerMode() {
  return document.querySelector('input[name="layerMode"]:checked').value;
}

function applyLayerMode() {
  const wantLines = layerMode() !== "points";
  state.pointModel.show = layerMode() !== "lines";
  if (state.lines) state.lines.model.show = wantLines && !state.linesDirty && !state.linesBuilding;
  if (wantLines && state.linesDirty && !state.linesBuilding) rebuildLines();
}

// 品質条件や距離の上限が変わったら線を作り直す。点だけの表示中は、線を表示する時まで待つ。
function invalidateLines() {
  state.linesDirty = true;
  applyLayerMode();
}

async function rebuildLines() {
  state.linesBuilding = true;
  applyLayerMode();
  $("linkInfo").textContent = "線を計算中";
  while (state.linesDirty) {
    state.linesDirty = false;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const links = buildLinks(Number($("linkDistance").value) * 1000);
    const shader = createLineShader();
    const linesUrl = createGlbUrl(createLinesGlb(links));
    const model = await loadModel(linesUrl, shader);
    URL.revokeObjectURL(linesUrl);
    if (state.linesDirty) {
      model.destroy();
      continue;
    }
    if (state.lines) viewer.scene.primitives.remove(state.lines.model);
    viewer.scene.primitives.add(model);
    state.lines = { model, shader };
    $("linkInfo").textContent =
      `線 ${links.children.length.toLocaleString("ja-JP")} 本。` +
      `結ぶ相手が見つからなかった点 ${links.unlinked.toLocaleString("ja-JP")} 点。`;
  }
  state.linesBuilding = false;
  applyLayerMode();
}

function updateLegend() {
  const byAltitude = colorByAltitude();
  setUniform("u_colorByAltitude", byAltitude);
  $("legendBar").style.background = rampCss(byAltitude ? ALT_STOPS : AGE_STOPS);
  if (byAltitude) {
    const maxKm = ALT_COLOR_MAX_M / 1000;
    $("legendLeft").textContent = "0 km";
    $("legendMid").textContent = `${maxKm / 2} km`;
    $("legendRight").textContent = `${maxKm} km 以上`;
  } else {
    $("legendLeft").textContent = "新しい";
    $("legendMid").textContent = "";
    $("legendRight").textContent = $("showAll").checked ? "古い (10分前)" : "古い (残す時間の端)";
  }
}

function addStations() {
  for (const station of state.meta.stations) {
    const entity = viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(station.lon, station.lat, 0),
      point: {
        pixelSize: 8,
        color: station.active ? Cesium.Color.fromCssColorString("#7ee0ff") : Cesium.Color.GRAY,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 1,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
      label: {
        text: station.active ? `${station.id} ${station.name}` : `${station.id} ${station.name} (停止中)`,
        font: "12px sans-serif",
        fillColor: Cesium.Color.WHITE,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: new Cesium.Cartesian2(8, 0),
        horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 400000),
      },
    });
    state.stationEntities.push(entity);
  }
}

function addRuler() {
  const { lon, lat } = state.meta.center;
  const topKm = RULER_KM[RULER_KM.length - 1];
  state.rulerEntities.push(
    viewer.entities.add({
      polyline: {
        positions: Cesium.Cartesian3.fromDegreesArrayHeights([lon, lat, 0, lon, lat, topKm * 1000]),
        width: 2,
        material: Cesium.Color.WHITE.withAlpha(0.8),
      },
    }),
  );
  for (const km of RULER_KM) {
    state.rulerEntities.push(
      viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(lon, lat, km * 1000),
        point: { pixelSize: 5, color: Cesium.Color.WHITE },
        label: {
          text: `${km} km`,
          font: "12px sans-serif",
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(-8, 0),
          horizontalOrigin: Cesium.HorizontalOrigin.RIGHT,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }),
    );
  }
}

// 点群の水平方向の重心を、視点を向ける先にする
function computeTarget(positions) {
  let east = 0;
  let north = 0;
  const count = positions.length / 3;
  for (let i = 0; i < count; i += 1) {
    east += positions[i * 3];
    north += positions[i * 3 + 1];
  }
  return Cesium.Matrix4.multiplyByPoint(
    state.modelMatrix,
    new Cesium.Cartesian3(east / count, north / count, 0),
    new Cesium.Cartesian3(),
  );
}

function flyTo(name) {
  const view = VIEWS[name];
  const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(state.target, new Cesium.Cartesian3());
  const center = Cesium.Cartesian3.add(
    state.target,
    Cesium.Cartesian3.multiplyByScalar(up, view.height, up),
    new Cesium.Cartesian3(),
  );
  viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(center, 1), {
    offset: new Cesium.HeadingPitchRange(
      Cesium.Math.toRadians(view.heading),
      Cesium.Math.toRadians(view.pitch),
      view.range,
    ),
    duration: 1.5,
  });
}

function setPlaying(playing) {
  state.playing = playing;
  state.lastFrame = performance.now();
  $("play").textContent = playing ? "停止" : "再生";
}

function seek(time) {
  state.time = Cesium.Math.clamp(time, 0, state.meta.seconds);
  updateView();
}

function onFrame() {
  if (!state.playing) return;
  const now = performance.now();
  const elapsed = (now - state.lastFrame) / 1000;
  state.lastFrame = now;
  const next = state.time + elapsed * Number($("speed").value);
  if (next >= state.meta.seconds) {
    setPlaying(false);
  }
  seek(next);
}

function setupControls() {
  $("play").addEventListener("click", () => {
    if (!state.playing && state.time >= state.meta.seconds) seek(0);
    if ($("showAll").checked) {
      $("showAll").checked = false;
      updateLegend();
    }
    setPlaying(!state.playing);
  });
  $("time").addEventListener("input", () => {
    setPlaying(false);
    seek(Number($("time").value));
  });
  $("timeline").addEventListener("pointerdown", (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setPlaying(false);
    seek(((event.clientX - rect.left) / rect.width) * state.meta.seconds);
  });
  for (const id of ["chi2", "minStations"]) {
    $(id).addEventListener("input", () => {
      computeFilteredCounts();
      updateView();
    });
  }
  for (const id of ["window", "pointSize", "glowDuration", "glowStrength", "linkDistance"]) {
    $(id).addEventListener("input", updateView);
  }
  // 線の作り直しは時間がかかるので、つまみを離した時だけ行う
  for (const id of ["chi2", "minStations", "linkDistance"]) {
    $(id).addEventListener("change", invalidateLines);
  }
  for (const radio of document.querySelectorAll('input[name="layerMode"]')) {
    radio.addEventListener("change", applyLayerMode);
  }
  $("showAll").addEventListener("change", () => {
    setPlaying(false);
    updateLegend();
    updateView();
  });
  for (const radio of document.querySelectorAll('input[name="colorMode"]')) {
    radio.addEventListener("change", updateLegend);
  }
  $("showStations").addEventListener("change", (event) => {
    for (const entity of state.stationEntities) entity.show = event.target.checked;
  });
  $("showRuler").addEventListener("change", (event) => {
    for (const entity of state.rulerEntities) entity.show = event.target.checked;
  });
  for (const button of document.querySelectorAll("[data-view]")) {
    button.addEventListener("click", () => flyTo(button.dataset.view));
  }
  window.addEventListener("resize", drawTimeline);
  viewer.scene.preRender.addEventListener(onFrame);
}

async function main() {
  state.meta = await (await fetchData(`${DATA_DIR}metadata.json`)).json();
  const meta = state.meta;
  $("subtitle").textContent =
    `${meta.location} ${meta.start_utc.slice(0, 10)} ${formatUtc(0).slice(0, 5)}` +
    ` から ${meta.seconds / 60} 分間 (UTC)`;
  $("time").max = meta.seconds;
  $("minStations").min = meta.station_count_range[0];
  $("minStations").max = meta.station_count_range[1];
  $("citation").textContent = `データ: ${meta.citation}`;

  $("status").textContent = "点群を読み込み中";
  const buffer = await (await fetchData(`${DATA_DIR}points.glb`)).arrayBuffer();
  const glb = parseGlb(buffer);
  state.times = glb.read("_TIME");
  state.chi2 = glb.read("_CHI2");
  state.stations = glb.read("_STATIONS");
  state.altitudes = glb.read("_ALT");
  state.positions = glb.read("POSITION");

  const pointShader = createPointShader();
  const glowShader = createGlowShader();
  state.shaders = [pointShader, glowShader];
  state.modelMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(
    Cesium.Cartesian3.fromDegrees(meta.center.lon, meta.center.lat, meta.center.alt),
  );
  // 同じ点群を、点を描く層と光を描く層の2つのモデルとして読み込む
  const pointsUrl = createGlbUrl(buffer);
  state.pointModel = viewer.scene.primitives.add(await loadModel(pointsUrl, pointShader));
  viewer.scene.primitives.add(await loadModel(pointsUrl, glowShader));
  URL.revokeObjectURL(pointsUrl);
  state.target = computeTarget(state.positions);
  $("linkNote").textContent =
    `推定した放電路の線は観測値ではない。各点を、${LINK_MAX_AGE_S} 秒以内に先に現れた点のうち、` +
    "距離の上限以内で最も近い点と結んだもの。線の太さは 1 ピクセル。";

  addStations();
  addRuler();
  computeFilteredCounts();
  setupControls();
  updateLegend();

  const busiest = state.perSecond.indexOf(Math.max(...state.perSecond));
  seek(busiest + 1);
  flyTo("oblique");
  $("status").textContent = `${state.times.length.toLocaleString("ja-JP")} 点を読み込んだ。`;
  await loadClouds();
}

main().catch((error) => {
  $("status").textContent = `読み込みに失敗した: ${error.message}`;
  console.error(error);
});
