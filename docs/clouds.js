"use strict";

// 雲の層: 気象レーダーの反射強度 (立体の点) と、気象衛星の雲の上面 (面)。
// main.js の viewer、$、fetchData、loadModel、rampGlsl、rampCss を使う。

const RADAR_DIR = "./data/nexrad/KHTX_20210612/";
const SATELLITE_DIR = "./data/goes16/M1_20210612/";

const DBZ_MIN = 10;
const DBZ_MAX = 65;
// 気象レーダーの表示でよく使われる、弱い所が青・緑、強い所が赤・紫の色の並び
const DBZ_STOPS = [
  { t: 0.0, rgb: [100, 170, 255] },
  { t: 0.18, rgb: [40, 200, 120] },
  { t: 0.45, rgb: [240, 220, 60] },
  { t: 0.64, rgb: [255, 140, 40] },
  { t: 0.82, rgb: [230, 40, 40] },
  { t: 1.0, rgb: [220, 60, 220] },
];
// 格子の間隔 (m)。点はこの大きさの丸として、距離に応じた画面上の大きさで描く
const RADAR_VOXEL_M = 1000;
const RADAR_POINT_SCALE = 1.6;
const RADAR_MAX_POINT_PX = 48;
// 雲の上面の傾き。面の法線と真上の向きの内積が MIN 以下なら消し、FULL 以上ならそのまま描く
const WALL_FLATNESS_MIN = 0.5;
const WALL_FLATNESS_FULL = 0.8;

const clouds = {
  radarMeta: null,
  satelliteMeta: null,
  radarModel: null,
  radarShader: null,
  cloudTopModel: null,
  cloudTopShader: null,
  time: 0,
};

function createRadarShader() {
  return new Cesium.CustomShader({
    lightingModel: Cesium.LightingModel.UNLIT,
    translucencyMode: Cesium.CustomShaderTranslucencyMode.TRANSLUCENT,
    uniforms: {
      u_time: { type: Cesium.UniformType.FLOAT, value: clouds.time },
      u_radarMinDbz: { type: Cesium.UniformType.FLOAT, value: Number($("radarMinDbz").value) },
      u_radarOpacity: { type: Cesium.UniformType.FLOAT, value: Number($("radarOpacity").value) },
    },
    varyings: {
      v_visible: Cesium.VaryingType.FLOAT,
    },
    vertexShaderText: `
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        bool current = u_time >= vsInput.attributes.t0 && u_time < vsInput.attributes.t1;
        v_visible = current && vsInput.attributes.dbz >= u_radarMinDbz ? 1.0 : 0.0;
        // 格子の大きさが画面上で何ピクセルになるかを、視点からの距離で求める
        vec4 eye = czm_modelView * vec4(vsInput.attributes.positionMC, 1.0);
        float pixels = ${RADAR_VOXEL_M.toFixed(1)} * czm_projection[1][1] * czm_viewport.w * 0.5 / max(-eye.z, 1.0);
        vsOutput.pointSize = v_visible > 0.5
          ? clamp(pixels * ${RADAR_POINT_SCALE.toFixed(2)}, 1.0, ${RADAR_MAX_POINT_PX.toFixed(1)})
          : 1.0;
      }
    `,
    fragmentShaderText: `
      ${rampGlsl("dbzColor", DBZ_STOPS)}
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec2 p = gl_PointCoord - vec2(0.5);
        float r2 = dot(p, p) * 4.0;
        if (v_visible < 0.5 || r2 > 1.0) {
          discard;
        }
        float t = clamp((fsInput.attributes.dbz - ${DBZ_MIN.toFixed(1)}) / ${(DBZ_MAX - DBZ_MIN).toFixed(1)}, 0.0, 1.0);
        material.diffuse = dbzColor(t);
        // 縁ほど薄く、弱い反射ほど薄くして、霧のように重ねる
        material.alpha = u_radarOpacity * (1.0 - r2) * mix(0.35, 1.0, t);
      }
    `,
  });
}

// 雲の上面のメッシュは楕円体面上にあり、頂点ごとの真上の向きへ雲頂高度だけ持ち上げる。
// 雲頂高度と可視画像は、1分ごとのコマを並べたテクスチャから、前後の2コマを引いて時刻で混ぜる。
function createCloudTopShader(heightTexture) {
  const { columns, rows } = clouds.satelliteMeta.atlas;
  // テクスチャは上下を反転して読み込まれるので、データの1行目 (北端) が v = 1 になる
  const atlasGlsl = `
    vec2 atlasUv(float frame, vec2 uv) {
      float column = mod(frame, ${columns.toFixed(1)});
      float row = floor(frame / ${columns.toFixed(1)});
      return vec2((column + uv.x) / ${columns.toFixed(1)}, 1.0 - (row + uv.y) / ${rows.toFixed(1)});
    }
  `;
  return new Cesium.CustomShader({
    lightingModel: Cesium.LightingModel.UNLIT,
    translucencyMode: Cesium.CustomShaderTranslucencyMode.TRANSLUCENT,
    uniforms: {
      u_cloudHeight: { type: Cesium.UniformType.SAMPLER_2D, value: heightTexture },
      u_cloudImage: {
        type: Cesium.UniformType.SAMPLER_2D,
        value: new Cesium.TextureUniform({ url: `${SATELLITE_DIR}cloud_image.png` }),
      },
      u_frameA: { type: Cesium.UniformType.FLOAT, value: 0 },
      u_frameB: { type: Cesium.UniformType.FLOAT, value: 0 },
      u_frameMix: { type: Cesium.UniformType.FLOAT, value: 0 },
      u_cloudOpacity: { type: Cesium.UniformType.FLOAT, value: Number($("cloudOpacity").value) },
      u_thinCloud: { type: Cesium.UniformType.FLOAT, value: Number($("thinCloud").value) },
    },
    varyings: {
      v_upEC: Cesium.VaryingType.VEC3,
    },
    vertexShaderText: `
      ${atlasGlsl}
      // R と G に上位と下位の 8 ビットで入れた高度 (m) を戻す
      float cloudHeight(float frame, vec2 uv) {
        vec4 texel = texture(u_cloudHeight, atlasUv(frame, uv));
        return (texel.r * 256.0 + texel.g) * 255.0;
      }
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        vec2 uv = vec2(vsInput.attributes.u, vsInput.attributes.v);
        float height = mix(cloudHeight(u_frameA, uv), cloudHeight(u_frameB, uv), u_frameMix);
        vec3 up = vec3(vsInput.attributes.upx, vsInput.attributes.upy, vsInput.attributes.upz);
        vsOutput.positionMC = vsInput.attributes.positionMC + up * height;
        v_upEC = czm_normal * up;
      }
    `,
    fragmentShaderText: `
      ${atlasGlsl}
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec2 uv = vec2(fsInput.attributes.u, fsInput.attributes.v);
        vec4 color = mix(texture(u_cloudImage, atlasUv(u_frameA, uv)), texture(u_cloudImage, atlasUv(u_frameB, uv)), u_frameMix);
        // 暗い (薄い) 雲ほど透明にする。u_thinCloud が 0 なら雲のある所をすべて描く
        float thick = u_thinCloud <= 0.0 ? 1.0 : smoothstep(u_thinCloud - 0.1, u_thinCloud + 0.1, color.r);
        // 高さの違う雲の境目にできる切り立った面は実在しないので、面の傾きが急な所を消す
        vec3 position = fsInput.attributes.positionEC;
        vec3 normal = normalize(cross(dFdx(position), dFdy(position)));
        float flatness = abs(dot(normal, normalize(v_upEC)));
        float alpha = color.a * thick * u_cloudOpacity * smoothstep(${WALL_FLATNESS_MIN.toFixed(2)}, ${WALL_FLATNESS_FULL.toFixed(2)}, flatness);
        if (alpha < 0.01) {
          discard;
        }
        material.diffuse = color.rgb;
        material.alpha = alpha;
      }
    `,
  });
}

// 時刻が入るコマの番号と、次のコマへの混ぜ具合。範囲外は端のコマに止める。
function cloudFrames(time) {
  const offsets = clouds.satelliteMeta.frames.map((frame) => frame.offset_s);
  if (time <= offsets[0]) return { a: 0, b: 0, mix: 0 };
  const last = offsets.length - 1;
  if (time >= offsets[last]) return { a: last, b: last, mix: 0 };
  const a = offsets.findIndex((offset, i) => time >= offset && time < offsets[i + 1]);
  return { a, b: a + 1, mix: (time - offsets[a]) / (offsets[a + 1] - offsets[a]) };
}

function currentRadarVolume(time) {
  const volumes = clouds.radarMeta.volumes;
  let current = volumes[0];
  for (const volume of volumes) {
    if (volume.offset_s <= time) current = volume;
  }
  return current;
}

function updateClouds(time) {
  clouds.time = time;
  $("radarMinDbzLabel").textContent = `${$("radarMinDbz").value} dBZ 以上`;
  $("radarOpacityLabel").textContent = Number($("radarOpacity").value).toFixed(2);
  $("cloudOpacityLabel").textContent = Number($("cloudOpacity").value).toFixed(2);
  $("thinCloudLabel").textContent = Number($("thinCloud").value) <= 0 ? "消さない" : Number($("thinCloud").value).toFixed(2);
  const info = [];
  if (clouds.radarShader) {
    clouds.radarShader.setUniform("u_time", time);
    clouds.radarShader.setUniform("u_radarMinDbz", Number($("radarMinDbz").value));
    clouds.radarShader.setUniform("u_radarOpacity", Number($("radarOpacity").value));
    clouds.radarModel.show = $("showRadar").checked;
    info.push(`レーダー: ${currentRadarVolume(time).start_utc.slice(11, 19)} に始まった立体観測`);
  }
  if (clouds.cloudTopShader) {
    const frames = cloudFrames(time);
    clouds.cloudTopShader.setUniform("u_frameA", frames.a);
    clouds.cloudTopShader.setUniform("u_frameB", frames.b);
    clouds.cloudTopShader.setUniform("u_frameMix", frames.mix);
    clouds.cloudTopShader.setUniform("u_cloudOpacity", Number($("cloudOpacity").value));
    clouds.cloudTopShader.setUniform("u_thinCloud", Number($("thinCloud").value));
    clouds.cloudTopModel.show = $("showCloudTop").checked;
    const nearest = frames.mix < 0.5 ? frames.a : frames.b;
    info.push(`衛星: ${clouds.satelliteMeta.frames[nearest].scan_midpoint_utc.slice(11, 19)} の画像に近い`);
  }
  $("cloudInfo").textContent = info.join("。");
}

async function loadRadar() {
  clouds.radarMeta = await (await fetchData(`${RADAR_DIR}metadata.json`)).json();
  const shader = createRadarShader();
  clouds.radarModel = viewer.scene.primitives.add(await loadModel(`${RADAR_DIR}reflectivity.glb`, shader));
  clouds.radarShader = shader;
  $("radarCitation").textContent = `レーダー: ${clouds.radarMeta.citation}`;
}

async function loadCloudTop() {
  clouds.satelliteMeta = await (await fetchData(`${SATELLITE_DIR}metadata.json`)).json();
  const { columns, rows, height_tile_size: size } = clouds.satelliteMeta.atlas;
  const heights = new Uint8Array(await (await fetchData(`${SATELLITE_DIR}cloud_height.bin`)).arrayBuffer());
  // 高度は上位と下位の 8 ビットに分けてあるので、隣の画素と補間せずに読む
  const heightTexture = new Cesium.TextureUniform({
    typedArray: heights,
    width: columns * size,
    height: rows * size,
    minificationFilter: Cesium.TextureMinificationFilter.NEAREST,
    magnificationFilter: Cesium.TextureMagnificationFilter.NEAREST,
  });
  const shader = createCloudTopShader(heightTexture);
  clouds.cloudTopModel = viewer.scene.primitives.add(await loadModel(`${SATELLITE_DIR}cloud_top.glb`, shader));
  clouds.cloudTopShader = shader;
  $("satelliteCitation").textContent = `衛星: ${clouds.satelliteMeta.citation}`;
}

function setupCloudControls() {
  $("radarLegend").style.background = rampCss(DBZ_STOPS);
  $("radarLegendLeft").textContent = `${DBZ_MIN} dBZ`;
  $("radarLegendRight").textContent = `${DBZ_MAX} dBZ 以上`;
  for (const id of ["showRadar", "showCloudTop"]) {
    $(id).addEventListener("change", () => updateClouds(clouds.time));
  }
  for (const id of ["radarMinDbz", "radarOpacity", "cloudOpacity", "thinCloud"]) {
    $(id).addEventListener("input", () => updateClouds(clouds.time));
  }
}

// 雲の層の読み込みに失敗しても、雷の表示は続けられるようにする
async function loadClouds() {
  setupCloudControls();
  const results = await Promise.allSettled([loadRadar(), loadCloudTop()]);
  const failed = results.filter((result) => result.status === "rejected");
  for (const result of failed) console.error(result.reason);
  updateClouds(clouds.time);
  if (failed.length > 0) {
    $("cloudInfo").textContent += ` 雲の層の読み込みに失敗した: ${failed.map((r) => r.reason.message).join(" / ")}`;
  }
}
