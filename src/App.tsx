import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Focus, EyeOff, Eye, SwitchCamera, CircleDot, SlidersHorizontal, Download, X, Maximize, Minimize } from 'lucide-react';

// --- WebGL Shaders ---
const vsSource = `
  attribute vec2 a_position;
  varying vec2 v_uv;
  void main() {
    v_uv = (a_position + 1.0) * 0.5;
    v_uv.y = 1.0 - v_uv.y;
    gl_Position = vec4(a_position, 0.0, 1.0);
  }
`;

const fsSource = `
  precision highp float;
  varying vec2 v_uv;
  uniform sampler2D u_video;
  uniform vec2 u_center;
  uniform float u_aspect;
  uniform float u_time;
  uniform float u_slices;
  uniform float u_zoom;
  uniform float u_prism;
  uniform int u_mode;
  uniform float u_saturation;

  #define PI 3.14159265358979323846

  vec2 triangleKaleidoscope(vec2 p) {
    p = p * 4.0;
    const vec2 s = vec2(1.0, 1.7320508);
    p = abs(p);
    for(int i = 0; i < 4; i++) {
      p = abs(p - 2.0 * min(0.0, dot(p, vec2(-s.x, s.y) * 0.5)) * vec2(-s.x, s.y) * 0.5);
      p = abs(p - 2.0 * min(0.0, dot(p, vec2(s.x, s.y) * 0.5)) * vec2(s.x, s.y) * 0.5);
    }
    return fract(p * 0.25);
  }

  vec2 squareKaleidoscope(vec2 p) {
    p = p * 2.2;
    return abs(mod(p - 1.0, 2.0) - 1.0);
  }

  vec2 radialKaleidoscope(vec2 p, float slices, float rotation) {
    float r = length(p);
    float a = atan(p.y, p.x) + rotation;
    float segment = (2.0 * PI) / max(2.0, slices);
    a = mod(a, segment);
    if (a > segment * 0.5) a = segment - a;
    vec2 uvWarp = vec2(cos(a), sin(a)) * r;
    return abs(mod(uvWarp + u_center - 1.0, 2.0) - 1.0);
  }

  void main() {
    vec2 uv = v_uv;
    vec2 p = uv - u_center;
    p.x *= u_aspect;
    p /= max(0.1, u_zoom);

    vec2 sampleCoord;
    if (u_mode == 1) {
      float cr = cos(u_time * 0.4), sr = sin(u_time * 0.4);
      sampleCoord = triangleKaleidoscope(vec2(p.x * cr - p.y * sr, p.x * sr + p.y * cr) + u_center);
    } else if (u_mode == 2) {
      float cr = cos(u_time * 0.35), sr = sin(u_time * 0.35);
      sampleCoord = squareKaleidoscope(vec2(p.x * cr - p.y * sr, p.x * sr + p.y * cr));
    } else {
      sampleCoord = radialKaleidoscope(p, u_slices, u_time);
    }

    sampleCoord = clamp(sampleCoord, 0.0, 1.0);

    vec4 finalColor;
    if (u_prism > 0.0) {
      vec2 shift = normalize(p + 0.0001) * (u_prism * 0.015);
      float rCol = texture2D(u_video, clamp(sampleCoord + shift, 0.0, 1.0)).r;
      float gCol = texture2D(u_video, sampleCoord).g;
      float bCol = texture2D(u_video, clamp(sampleCoord - shift, 0.0, 1.0)).b;
      finalColor = vec4(rCol, gCol, bCol, 1.0);
    } else {
      finalColor = texture2D(u_video, sampleCoord);
    }

    vec3 gray = vec3(dot(finalColor.rgb, vec3(0.299, 0.587, 0.114)));
    finalColor.rgb = mix(gray, finalColor.rgb, u_saturation);
    gl_FragColor = finalColor;
  }
`;

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const fallbackCanvasRef = useRef<HTMLCanvasElement>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // App State
  const [slices, setSlices] = useState(8);
  const [speed, setSpeed] = useState(0.6);
  const [zoom, setZoom] = useState(1.2);
  const [prism, setPrism] = useState(0.3);
  const [mode, setMode] = useState(0); // 0: Radial, 1: Triangle, 2: Square
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [zenMode, setZenMode] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [activePreset, setActivePreset] = useState('mandala8');
  
  // UI Specific State
  const [fps, setFps] = useState(60);
  const [snapshotData, setSnapshotData] = useState<string | null>(null);
  const [focalPoint, setFocalPoint] = useState<{ x: number, y: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const handleFullscreenChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else if (document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch (err) {
      showToast("Fullscreen wordt niet ondersteund op dit apparaat.");
    }
  };

  // We use a mutable ref for render loop values to avoid dependency issues in requestAnimationFrame
  const renderState = useRef({
    slices: 8.0,
    speed: 0.6,
    zoom: 1.2,
    prism: 0.3,
    mode: 0,
    saturation: 1.3,
    centerX: 0.5,
    centerY: 0.5,
    time: 0,
    lastFrameTime: performance.now(),
    isSimulatedSource: false,
    gl: null as WebGLRenderingContext | null,
    program: null as WebGLProgram | null,
    videoTexture: null as WebGLTexture | null,
    uniforms: {} as Record<string, WebGLUniformLocation | null>
  });

  // Sync React state to Render state
  useEffect(() => {
    renderState.current.slices = slices;
    renderState.current.speed = speed;
    renderState.current.zoom = zoom;
    renderState.current.prism = prism;
    renderState.current.mode = mode;
  }, [slices, speed, zoom, prism, mode]);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 2000);
  }, []);

  // Initialize WebGL
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, antialias: true, alpha: false }) || 
               (canvas.getContext('experimental-webgl', { preserveDrawingBuffer: true, alpha: false }) as WebGLRenderingContext);

    if (!gl) {
      showToast('WebGL wordt niet ondersteund');
      return;
    }

    const createShader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };

    const program = gl.createProgram()!;
    gl.attachShader(program, createShader(gl.VERTEX_SHADER, vsSource));
    gl.attachShader(program, createShader(gl.FRAGMENT_SHADER, fsSource));
    gl.linkProgram(program);
    gl.useProgram(program);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);

    const pos = gl.getAttribLocation(program, "a_position");
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);

    const uniforms = {
      video: gl.getUniformLocation(program, "u_video"),
      center: gl.getUniformLocation(program, "u_center"),
      aspect: gl.getUniformLocation(program, "u_aspect"),
      time: gl.getUniformLocation(program, "u_time"),
      slices: gl.getUniformLocation(program, "u_slices"),
      zoom: gl.getUniformLocation(program, "u_zoom"),
      prism: gl.getUniformLocation(program, "u_prism"),
      mode: gl.getUniformLocation(program, "u_mode"),
      saturation: gl.getUniformLocation(program, "u_saturation")
    };

    const videoTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, videoTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([10, 30, 60, 255]));

    renderState.current.gl = gl;
    renderState.current.program = program;
    renderState.current.uniforms = uniforms;
    renderState.current.videoTexture = videoTexture;

    let reqId: number;

    const drawProceduralPattern = (t: number) => {
      const fb = fallbackCanvasRef.current;
      if (!fb) return;
      const ctx = fb.getContext('2d');
      if (!ctx) return;
      
      ctx.fillStyle = '#050711';
      ctx.fillRect(0, 0, 512, 512);
      for (let i = 8; i > 0; i--) {
        ctx.beginPath();
        ctx.arc(256, 256, i * 28 + Math.sin(t * 2.5 + i) * 14, 0, Math.PI * 2);
        ctx.strokeStyle = `hsl(${(t * 40 + i * 40) % 360}, 95%, 60%)`;
        ctx.lineWidth = 12;
        ctx.stroke();
      }
    };

    const render = (now: number) => {
      reqId = requestAnimationFrame(render);
      const state = renderState.current;
      const delta = (now - state.lastFrameTime) / 1000;
      state.lastFrameTime = now;
      
      if (delta > 0 && Math.random() < 0.05) {
        setFps(Math.round(1 / delta));
      }

      if (canvas.width !== window.innerWidth || canvas.height !== window.innerHeight) {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
        gl.viewport(0, 0, canvas.width, canvas.height);
      }

      state.time += delta * state.speed;

      gl.bindTexture(gl.TEXTURE_2D, state.videoTexture);
      
      const vid = videoRef.current;
      if (!state.isSimulatedSource && vid && vid.readyState >= 2 && vid.videoWidth > 0 && !vid.paused) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, vid);
      } else if (fallbackCanvasRef.current) {
        drawProceduralPattern(now * 0.0015);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fallbackCanvasRef.current);
      }

      gl.uniform1i(state.uniforms.video, 0);
      gl.uniform2f(state.uniforms.center, state.centerX, state.centerY);
      gl.uniform1f(state.uniforms.aspect, canvas.width / canvas.height);
      gl.uniform1f(state.uniforms.time, state.time);
      gl.uniform1f(state.uniforms.slices, state.slices);
      gl.uniform1f(state.uniforms.zoom, state.zoom);
      gl.uniform1f(state.uniforms.prism, state.prism);
      gl.uniform1i(state.uniforms.mode, state.mode);
      gl.uniform1f(state.uniforms.saturation, state.saturation);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
    };

    reqId = requestAnimationFrame(render);

    return () => cancelAnimationFrame(reqId);
  }, []);

  // Camera Setup
  useEffect(() => {
    let stream: MediaStream | null = null;
    
    const setupCamera = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } }
        });
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        renderState.current.isSimulatedSource = false;
        showToast("Camera gestart 📷");
      } catch (e) {
        renderState.current.isSimulatedSource = true;
        showToast("Demopatroon geladen ✨ (Camera niet beschikbaar)");
      }
    };
    
    setupCamera();

    return () => {
      if (stream) {
        stream.getTracks().forEach(t => t.stop());
      }
    };
  }, [facingMode, showToast]);

  const handlePointerDown = (e: React.PointerEvent) => {
    // Avoid interfering with UI clicks
    if ((e.target as HTMLElement).closest('header, footer, .modal-box, .zen-restore-btn')) return;
    
    renderState.current.centerX = e.clientX / window.innerWidth;
    renderState.current.centerY = e.clientY / window.innerHeight;
    
    setFocalPoint({ x: e.clientX, y: e.clientY });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!focalPoint) return;
    renderState.current.centerX = e.clientX / window.innerWidth;
    renderState.current.centerY = e.clientY / window.innerHeight;
    setFocalPoint({ x: e.clientX, y: e.clientY });
  };

  const handlePointerUp = () => {
    if (focalPoint) {
      setTimeout(() => setFocalPoint(null), 300);
    }
  };

  const applyPreset = (type: string) => {
    setActivePreset(type);
    if (type === 'mandala8') { setMode(0); setSlices(8); setSpeed(0.6); setZoom(1.2); }
    if (type === 'triangle') { setMode(1); setSpeed(0.5); setZoom(1.0); }
    if (type === 'hexagonal') { setMode(0); setSlices(6); setSpeed(0.7); setZoom(1.1); }
    if (type === 'crystal12') { setMode(0); setSlices(12); setSpeed(0.8); setZoom(1.4); }
  };

  const captureSnapshot = () => {
    if (canvasRef.current) {
      const dataUrl = canvasRef.current.toDataURL('image/png');
      setSnapshotData(dataUrl);
    }
  };

  return (
    <div 
      className="fixed inset-0 w-full h-full bg-black text-slate-100 font-sans select-none touch-none overflow-hidden"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      {/* WebGL Canvas */}
      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full object-cover z-0" />
      
      {/* Hidden elements */}
      <video ref={videoRef} playsInline autoPlay muted className="hidden" />
      <canvas ref={fallbackCanvasRef} width="512" height="512" className="hidden" />

      {/* Focus Indicator */}
      {focalPoint && (
        <div 
          className="absolute w-12 h-12 -ml-6 -mt-6 rounded-full border-2 border-sky-400 shadow-[0_0_14px_rgba(56,189,248,0.8)] pointer-events-none z-10 transition-transform duration-75"
          style={{ left: focalPoint.x, top: focalPoint.y, transform: 'scale(1)' }}
        />
      )}

      {/* Restore UI Button (Visible only in Zen Mode) */}
      <div className={`absolute top-4 right-4 z-30 transition-all duration-300 ${zenMode ? 'opacity-100 scale-100' : 'opacity-0 scale-75 pointer-events-none'}`}>
        <button 
          onClick={() => setZenMode(false)}
          className="zen-restore-btn w-10 h-10 rounded-full bg-slate-800/50 backdrop-blur-md border border-white/20 flex items-center justify-center active:scale-90 shadow-lg transition-colors hover:bg-slate-700/70"
          title="Toon menu"
        >
          <Eye className="w-5 h-5 text-sky-400" />
        </button>
      </div>

      {/* Header */}
      <header className={`absolute top-0 inset-x-0 z-20 flex items-center justify-between p-4 max-w-lg mx-auto transition-all duration-300 ${zenMode ? 'opacity-0 -translate-y-4 pointer-events-none' : 'opacity-100'}`}>
        <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold tracking-wider bg-slate-900/70 backdrop-blur-md border border-white/15">
          <span className="bg-gradient-to-r from-sky-400 to-teal-300 bg-clip-text text-transparent">
            CALEIDOSCOOP
          </span>
          <span className="font-mono text-[10px] text-slate-400 border-l border-white/15 pl-2">
            {fps} FPS
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button 
            onClick={toggleFullscreen} 
            className="w-9 h-9 rounded-full bg-slate-800/75 backdrop-blur-md border border-white/20 flex items-center justify-center active:scale-90 transition-transform"
            title="Volledig scherm"
          >
            {isFullscreen ? <Minimize className="w-4 h-4 text-slate-200" /> : <Maximize className="w-4 h-4 text-slate-200" />}
          </button>
          <button 
            onClick={() => {
              setZenMode(true);
              showToast("UI verborgen. Druk op het oog-icoon om terug te halen.");
            }} 
            className="w-9 h-9 rounded-full bg-slate-800/75 backdrop-blur-md border border-white/20 flex items-center justify-center active:scale-90 transition-transform"
            title="Verberg menu"
          >
            <EyeOff className="w-4 h-4 text-sky-400" />
          </button>
          <button 
            onClick={() => setFacingMode(prev => prev === 'environment' ? 'user' : 'environment')} 
            className="w-9 h-9 rounded-full bg-slate-800/75 backdrop-blur-md border border-white/20 flex items-center justify-center active:scale-90 transition-transform"
            title="Wissel camera"
          >
            <SwitchCamera className="w-4 h-4 text-slate-200" />
          </button>
        </div>
      </header>

      {/* Footer */}
      <footer className={`absolute bottom-0 inset-x-0 z-20 p-4 pb-8 max-w-md mx-auto flex flex-col gap-3 transition-all duration-300 ${zenMode ? 'opacity-0 translate-y-8 pointer-events-none' : 'opacity-100'}`}>
        
        {/* Presets */}
        <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-hide snap-x">
          {[
            { id: 'mandala8', label: '☸️ 8-Spiegels' },
            { id: 'triangle', label: '🔺 Driehoek' },
            { id: 'hexagonal', label: '❄️ Sneeuwvlok' },
            { id: 'crystal12', label: '💎 Kristal' }
          ].map(preset => (
            <button
              key={preset.id}
              onClick={() => applyPreset(preset.id)}
              className={`px-3.5 py-1.5 rounded-full text-xs whitespace-nowrap backdrop-blur-md border transition-colors snap-center
                ${activePreset === preset.id 
                  ? 'bg-sky-900/60 border-sky-400/60 text-sky-300' 
                  : 'bg-slate-800/75 border-white/20 text-slate-200'}`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {/* Sliders Panel */}
        {panelOpen && (
          <div className="bg-slate-900/70 backdrop-blur-md border border-white/15 rounded-2xl p-4 flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <div className="flex justify-between text-[11px] text-slate-300">
                <span>Spiegelsegmenten</span>
                <span className="text-sky-400 font-mono">{slices}</span>
              </div>
              <input type="range" min="2" max="24" step="1" value={slices} onChange={e => setSlices(parseFloat(e.target.value))} className="w-full accent-sky-400" />
            </div>
            
            <div className="flex flex-col gap-1">
              <div className="flex justify-between text-[11px] text-slate-300">
                <span>Draaisnelheid</span>
                <span className="text-sky-400 font-mono">{speed.toFixed(1)}x</span>
              </div>
              <input type="range" min="-3" max="3" step="0.1" value={speed} onChange={e => setSpeed(parseFloat(e.target.value))} className="w-full accent-sky-400" />
            </div>
            
            <div className="grid grid-cols-2 gap-3 pt-2 border-t border-white/10">
              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-[11px] text-slate-300">
                  <span>Zoom</span>
                  <span className="text-sky-400 font-mono">{zoom.toFixed(1)}x</span>
                </div>
                <input type="range" min="0.4" max="3.5" step="0.1" value={zoom} onChange={e => setZoom(parseFloat(e.target.value))} className="w-full accent-sky-400" />
              </div>
              
              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-[11px] text-slate-300">
                  <span>Prisma</span>
                  <span className="text-sky-400 font-mono">{prism.toFixed(2)}</span>
                </div>
                <input type="range" min="0" max="1" step="0.05" value={prism} onChange={e => setPrism(parseFloat(e.target.value))} className="w-full accent-sky-400" />
              </div>
            </div>
            
            <div className="pt-1">
              <select 
                value={mode} 
                onChange={e => setMode(parseInt(e.target.value))}
                className="w-full bg-slate-900/90 border border-white/20 text-sky-200 text-xs p-2 rounded-lg outline-none"
              >
                <option value={0}>Radiale Caleidoscoop</option>
                <option value={1}>Driehoeks-Raster (Buis)</option>
                <option value={2}>Vierkants-Raster</option>
              </select>
            </div>
          </div>
        )}

        {/* Action Bar */}
        <div className="flex items-center justify-between px-2 mt-1">
          <button 
            onClick={() => {
              renderState.current.centerX = 0.5;
              renderState.current.centerY = 0.5;
              showToast("Gecentreerd 🎯");
            }}
            className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs bg-slate-800/75 backdrop-blur-md border border-white/20 active:scale-95 transition-transform"
          >
            <Focus className="w-4 h-4 text-sky-400" />
            <span>Centrum</span>
          </button>

          <button 
            onClick={captureSnapshot}
            className="w-14 h-14 rounded-full bg-gradient-to-br from-sky-600 to-teal-500 border-2 border-white/90 shadow-[0_0_18px_rgba(14,165,233,0.6)] flex items-center justify-center active:scale-90 transition-transform"
          >
            <CircleDot className="w-6 h-6 text-white" />
          </button>

          <button 
            onClick={() => setPanelOpen(!panelOpen)}
            className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs bg-slate-800/75 backdrop-blur-md border border-white/20 active:scale-95 transition-transform"
          >
            <SlidersHorizontal className="w-4 h-4 text-sky-400" />
            <span>{panelOpen ? 'Sluit' : 'Opties'}</span>
          </button>
        </div>
      </footer>

      {/* Snapshot Modal */}
      {snapshotData && (
        <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900/90 border border-sky-400/30 rounded-3xl p-5 w-full max-w-sm flex flex-col gap-4 shadow-2xl">
            <div className="flex justify-between items-center px-1">
              <h4 className="text-sm font-semibold text-sky-200">Caleidoscoop Foto</h4>
              <button onClick={() => setSnapshotData(null)} className="text-slate-400 hover:text-white transition-colors">
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <div className="w-full aspect-square rounded-2xl overflow-hidden bg-black border border-white/10">
              <img src={snapshotData} alt="Snapshot" className="w-full h-full object-contain" />
            </div>
            
            <div className="flex gap-2">
              <a 
                href={snapshotData} 
                download="caleidoscoop.png" 
                className="flex-1 flex items-center justify-center gap-2 p-3 bg-sky-500 hover:bg-sky-400 text-slate-950 text-sm font-bold rounded-xl transition-colors"
              >
                <Download className="w-4 h-4" />
                Downloaden
              </a>
              <button 
                onClick={() => setSnapshotData(null)}
                className="px-5 py-3 bg-slate-800 hover:bg-slate-700 text-sm font-medium rounded-xl transition-colors"
              >
                Sluiten
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast */}
      <div className={`fixed top-18 left-1/2 -translate-x-1/2 z-50 px-4 py-1.5 rounded-full text-xs font-medium text-sky-200 bg-slate-900/80 backdrop-blur-md border border-white/10 transition-all duration-300 ${toastMessage ? 'opacity-100 scale-100' : 'opacity-0 scale-95 pointer-events-none'}`}>
        {toastMessage}
      </div>

    </div>
  );
}
