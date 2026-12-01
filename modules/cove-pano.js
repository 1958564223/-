/**
 * 云中漫步 · 360 全景球面渲染器 (2026-12-02)
 * ------------------------------------------------------------------
 * 把 Mapillary 的等距圆柱全景图 (2048×1024, 2:1) 贴到球面内壁，
 * 相机站在球心，可以自由转头（拖动），并能沿路线一步步走。
 *
 * 为什么用 WebGL 而不是 CSS 3D 柱面：
 *   CSS 柱面在竖屏手机上看天顶/地平畸变很严重（越靠上下极点拉得越扁），
 *   而全景图上下两端正是天顶和地面 —— 畸变最明显的地方全在柱面方案的死穴上。
 *   WebGL 球面是真球体，天顶地平都是对的。
 *
 * 为什么不用 three.js：
 *   这儿只需要一个球 + 一个相机 + 一张贴图，自己写不到 300 行，
 *   免得为一个 demo 拉进一个几百 KB 的库。
 *
 * 【坐标系约定】(全文件统一, 改一处就要改另一处)
 *   世界:  +Y = 天顶,  -Z = 正北,  +X = 正东
 *   罗盘角 heading: 0 = 正北, 顺时针为正, 90 = 正东
 *   贴图:  等距圆柱, u=0.5 是图的正中间那一列, v=0 是天顶那一行
 *   贴图中心对应的罗盘角 = A_center (来自 Mapillary 的 compass_angle)
 *   于是某条视线的贴图 u = 0.5 + (heading - A_center) / 360
 *
 * 对外接口：
 *   const pano = CovePano.create(canvas, { onError });
 *   pano.setSource(url)          // 加载全景图（要走同源代理，否则 canvas 被污染）
 *   pano.setHeading(deg)         // 相机罗盘角
 *   pano.setPitch(deg)           // 上下看，-85 ~ 85
 *   pano.setCenterHeading(deg)   // 贴图中心对应的罗盘角
 *   pano.render()
 *   pano.captureDataURL()        // 截当前视角（给 AI 看的那一帧）
 *   pano.destroy()
 *
 * 降级：拿不到 WebGL 时，用 2D canvas 平移等距圆柱窗口 —— 不是真球面，但能看能拖。
 */

(function (global) {
  'use strict';

  const DEG = Math.PI / 180;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const norm360 = (d) => ((d % 360) + 360) % 360;

  // ================================================================ 矩阵小工具（列主序）

  function mat4Multiply(a, b) {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] =
          a[r] * b[c * 4] +
          a[4 + r] * b[c * 4 + 1] +
          a[8 + r] * b[c * 4 + 2] +
          a[12 + r] * b[c * 4 + 3];
      }
    }
    return out;
  }

  function mat4Perspective(fovYRad, aspect, near, far) {
    const f = 1 / Math.tan(fovYRad / 2);
    const nf = 1 / (near - far);
    return new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) * nf, -1,
      0, 0, 2 * far * near * nf, 0
    ]);
  }

  /**
   * 相机在 eye 看向 center，up 为世界上方向。
   *
   * ⚠️ 平移项必须用 eye 算 (-dot(axis, eye)), 不能用 center。
   *   本项目的相机永远在原点 (球心), 用 center 算会把整个球推到相机背后 → 画面全黑。
   *   (2026-12-02 实测踩过。)
   */
  function mat4LookAt(eye, center, up) {
    const z = [eye[0] - center[0], eye[1] - center[1], eye[2] - center[2]];
    const zLen = Math.hypot(z[0], z[1], z[2]) || 1;
    z[0] /= zLen; z[1] /= zLen; z[2] /= zLen;

    let x = [
      up[1] * z[2] - up[2] * z[1],
      up[2] * z[0] - up[0] * z[2],
      up[0] * z[1] - up[1] * z[0]
    ];
    let xLen = Math.hypot(x[0], x[1], x[2]);
    if (xLen < 1e-6) {
      x = [z[1], -z[0], 0];           // up 跟视线几乎平行 → 换个参考轴
      xLen = Math.hypot(x[0], x[1], x[2]) || 1;
    }
    x[0] /= xLen; x[1] /= xLen; x[2] /= xLen;

    const y = [
      z[1] * x[2] - z[2] * x[1],
      z[2] * x[0] - z[0] * x[2],
      z[0] * x[1] - z[1] * x[0]
    ];

    // 列主序: 第 4 列是平移项 -dot(axis, eye)
    return new Float32Array([
      x[0], y[0], z[0], 0,
      x[1], y[1], z[1], 0,
      x[2], y[2], z[2], 0,
      -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2]),
      -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2]),
      -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]),
      1
    ]);
  }

  // ================================================================ 球网格

  /**
   * 单位球（半径 1）的经纬网格。
   *
   * 顶点位置直接用罗盘角 A 摆:
   *   x = sinPhi * sin(A)      A 从正北顺时针
   *   y = cosPhi               phi 从天顶量起
   *   z = -sinPhi * cos(A)
   *
   * 贴图 u 用的是【世界经度】 A/360（跟 A_center 无关），
   * 真正的贴图坐标在着色器里算: u = u_attr + (0.5 - A_center/360)。
   * 这样换 A_center 不用重建网格。
   *
   * 接缝: 经度方向复制一列顶点（u 从 0 到 1），位置相同、uv 不同，
   * 跨接缝靠纹理 REPEAT 环绕，不会把整条经线拉花。
   */
  function buildSphere(segU, segV) {
    const positions = [];
    const uvs = [];
    const indices = [];

    for (let j = 0; j <= segV; j++) {
      const v = j / segV;              // 0 = 天顶, 1 = 地面
      const phi = v * Math.PI;
      const sinPhi = Math.sin(phi);
      const cosPhi = Math.cos(phi);

      for (let i = 0; i <= segU; i++) {
        const u = i / segU;             // 世界经度比例
        const A = u * Math.PI * 2;      // 罗盘角（弧度）
        positions.push(
          sinPhi * Math.sin(A),
          cosPhi,
          -sinPhi * Math.cos(A)
        );
        uvs.push(u, v);
      }
    }

    const rowLen = segU + 1;
    for (let j = 0; j < segV; j++) {
      for (let i = 0; i < segU; i++) {
        const a = j * rowLen + i;
        const b = a + 1;
        const c = a + rowLen;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }

    return {
      positions: new Float32Array(positions),
      uvs: new Float32Array(uvs),
      indices: new Uint16Array(indices),
      count: indices.length
    };
  }

  /**
   * 竖屏手机上, 垂直视场角按"水平视场角"反推更合理。
   * 直接给垂直 FOV 的话, 竖屏 (430x900, 比例 0.48) 水平只能看到 ~35°,
   * 转头时感觉被"挤"在一条窄缝里 —— 全景的意义就没了。
   * 所以: 先定水平 FOV (默认 78°), 再按画面比例推出垂直 FOV, 并夹在 55~100° 之间
   * (太高的垂直 FOV 会让天顶地平严重畸变)。
   */
  function verticalFovDeg(w, h, fovDeg) {
    const aspect = Math.max(0.05, w / Math.max(1, h));
    const tanH = Math.tan((fovDeg * DEG) / 2);
    const v = 2 * Math.atan(tanH / aspect) / DEG;
    return Math.max(55, Math.min(100, v));
  }

  // ================================================================ 着色器
  const VERT_SRC = `
    attribute vec3 aPos;
    attribute vec2 aUv;
    uniform mat4 uProj;
    uniform mat4 uView;
    varying vec2 vUv;
    void main() {
      vUv = aUv;
      gl_Position = uProj * uView * vec4(aPos, 1.0);
    }
  `;

  const FRAG_SRC = `
    precision mediump float;
    uniform sampler2D uTex;
    uniform float uOffset;
    varying vec2 vUv;
    void main() {
      // u_attr 是世界经度比例; uOffset 把"贴图中心"对准 A_center
      float u = vUv.x + uOffset;
      gl_FragColor = texture2D(uTex, vec2(u, vUv.y));
    }
  `;

  // ================================================================ 主实现

  function create(canvas, options) {
    const opt = options || {};
    const onError = typeof opt.onError === 'function' ? opt.onError : function () {};

    const state = {
      heading: 0,
      pitch: 0,
      centerHeading: 0,
      fov: 78,             // 水平视场角（度）
      image: null,
      texture: null,
      ready: false,
      degraded: false,
      segU: 96,
      segV: 48
    };

    // ⚠️⚠️ 千万别在这里先拿 2d 上下文!
    //   canvas 一旦创建了 2d 上下文, 再调 getContext('webgl') 就【永远返回 null】,
    //   于是 WebGL 分支永远走不到, 静默掉进平面降级模式。
    //   (2026-12-02 实测踩过: 明明 headless Edge 里 WebGL 好好的, 画面却是平的。)
    // 所以 2d 上下文要等到真降级了再懒获取。
    let ctx2d = null;
    function get2d() {
      if (!ctx2d) {
        try { ctx2d = canvas.getContext('2d'); } catch (e) { ctx2d = null; }
      }
      return ctx2d;
    }

    let gl = null;
    let program = null;
    let buffers = null;
    let uProj = null, uView = null, uTex = null, uOffset = null;
    let indexCount = 0;

    try {
      gl = canvas.getContext('webgl', {
        alpha: false, antialias: false, preserveDrawingBuffer: true
      }) || canvas.getContext('experimental-webgl', {
        alpha: false, antialias: false, preserveDrawingBuffer: true
      });
    } catch (e) {
      gl = null;
    }

    if (gl) {
      try {
        const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
        program = gl.createProgram();
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new Error(gl.getProgramInfoLog(program) || 'shader link failed');
        }
        gl.useProgram(program);

        const sphere = buildSphere(state.segU, state.segV);
        indexCount = sphere.count;

        buffers = { pos: gl.createBuffer(), uv: gl.createBuffer(), idx: gl.createBuffer() };

        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.pos);
        gl.bufferData(gl.ARRAY_BUFFER, sphere.positions, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.uv);
        gl.bufferData(gl.ARRAY_BUFFER, sphere.uvs, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.idx);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, sphere.indices, gl.STATIC_DRAW);

        uProj = gl.getUniformLocation(program, 'uProj');
        uView = gl.getUniformLocation(program, 'uView');
        uTex = gl.getUniformLocation(program, 'uTex');
        uOffset = gl.getUniformLocation(program, 'uOffset');

        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.clearColor(0.04, 0.05, 0.07, 1);
      } catch (err) {
        gl = null;
        state.degraded = true;
        onError('WebGL 初始化失败：' + (err && err.message ? err.message : err));
      }
    } else {
      state.degraded = true;
      onError('这台设备/浏览器拿不到 WebGL，已切到平面降级模式');
    }

    function compileShader(glCtx, type, src) {
      const sh = glCtx.createShader(type);
      glCtx.shaderSource(sh, src);
      glCtx.compileShader(sh);
      if (!glCtx.getShaderParameter(sh, glCtx.COMPILE_STATUS)) {
        throw new Error(glCtx.getShaderInfoLog(sh) || 'shader compile failed');
      }
      return sh;
    }

    // ------------------------------------------------------ 贴图

    function setTexture(img) {
      if (!gl) return;
      if (state.texture) gl.deleteTexture(state.texture);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      state.texture = tex;
    }

    /**
     * 加载全景图。
     * url 要指到同源代理（/api/mapillary-proxy?action=image&u=...），
     * 这样 canvas 不会被污染，captureDataURL 才不会抛 SecurityError。
     */
    async function setSource(url) {
      state.ready = false;
      const img = await loadImage(url);
      state.image = img;
      if (gl) setTexture(img);
      state.ready = true;
      render();
      return img;
    }

    function loadImage(url) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('全景图加载失败：' + url));
        img.src = url;
      });
    }

    // ------------------------------------------------------ 视角

    function setHeading(deg) {
      state.heading = norm360(deg);
      render();
    }

    function setPitch(deg) {
      state.pitch = clamp(deg, -85, 85);
      render();
    }

    function setCenterHeading(deg) {
      state.centerHeading = norm360(deg);
      render();
    }

    function getView() {
      return {
        heading: state.heading,
        pitch: state.pitch,
        centerHeading: state.centerHeading
      };
    }

    // ------------------------------------------------------ 绘制

    function resizeCanvas() {
      const dpr = Math.min(global.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round((canvas.clientWidth || 300) * dpr));
      const h = Math.max(1, Math.round((canvas.clientHeight || 150) * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      return { w, h };
    }

    function render() {
      const size = resizeCanvas();
      if (!gl) { render2d(size.w, size.h); return; }

      gl.viewport(0, 0, size.w, size.h);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      if (!state.image) return;

      const yaw = state.heading * DEG;
      const pitch = state.pitch * DEG;
      const cp = Math.cos(pitch);
      const center = [
        Math.sin(yaw) * cp,
        Math.sin(pitch),
        -Math.cos(yaw) * cp
      ];

      const proj = mat4Perspective(
        verticalFovDeg(size.w, size.h, state.fov) * DEG,
        size.w / Math.max(1, size.h), 0.05, 10
      );
      const view = mat4LookAt([0, 0, 0], center, [0, 1, 0]);

      gl.useProgram(program);
      gl.uniformMatrix4fv(uProj, false, proj);
      gl.uniformMatrix4fv(uView, false, view);
      // u = u_attr + (0.5 - A_center/360)
      gl.uniform1f(uOffset, 0.5 - state.centerHeading / 360);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, state.texture);
      gl.uniform1i(uTex, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, buffers.pos);
      const aPos = gl.getAttribLocation(program, 'aPos');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers.uv);
      const aUv = gl.getAttribLocation(program, 'aUv');
      gl.enableVertexAttribArray(aUv);
      gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.idx);

      gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_SHORT, 0);
    }

    // 降级渲染: 等距圆柱窗口平移（横向按视场角开窗，纵向按俯仰裁）
    function render2d(w, h) {
      const c2 = get2d();
      if (!c2) return;
      c2.fillStyle = '#0a0c10';
      c2.fillRect(0, 0, w, h);
      const img = state.image;
      if (!img) return;

      const imgW = img.naturalWidth || img.width;
      const imgH = img.naturalHeight || img.height;
      const viewDeg = 90;
      const srcW = (imgW * viewDeg) / 360;
      const srcH = srcW * (h / w);

      const uCenter = 0.5 + (state.heading - state.centerHeading) / 360;
      const srcX = uCenter * imgW - srcW / 2;
      const vCenter = 0.5 - state.pitch / 180;
      const srcY = vCenter * imgH - srcH / 2;

      c2.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, w, h);
    }

    // ------------------------------------------------------ 截当前视角

    /** 截当前这一屏（给 AI 看的那一帧） */
    function captureDataURL(type, quality) {
      if (!state.ready) return '';
      try {
        render();
        return canvas.toDataURL(type || 'image/jpeg', quality || 0.82);
      } catch (e) {
        return '';
      }
    }

    function destroy() {
      if (gl) {
        if (state.texture) gl.deleteTexture(state.texture);
        if (program) gl.deleteProgram(program);
        if (buffers) {
          if (buffers.pos) gl.deleteBuffer(buffers.pos);
          if (buffers.uv) gl.deleteBuffer(buffers.uv);
          if (buffers.idx) gl.deleteBuffer(buffers.idx);
        }
      }
      state.texture = null;
      state.image = null;
      state.ready = false;
    }

    return {
      setSource,
      setHeading,
      setPitch,
      setCenterHeading,
      getView,
      render,
      captureDataURL,
      destroy,
      get isDegraded() { return state.degraded; },
      get isReady() { return state.ready; }
    };
  }

  global.CovePano = { create, buildSphere };
})(typeof window !== 'undefined' ? window : globalThis);
