import { Component, useState, useEffect, useRef, useCallback, type ErrorInfo, type ReactNode } from 'react';
import * as THREE from 'three';
import {
  Box,
  Sliders,
  Network,
  Clock,
  Layers,
  ChevronDown,
} from 'lucide-react';
import { TopBar } from './components/TopBar';
import { Viewport3D, type Viewport3DHandle } from './components/Viewport3D';
import { OutlinerPanel } from './components/OutlinerPanel';
import { PropertiesPanel } from './components/PropertiesPanel';
import { ShaderNodeEditor } from './components/ShaderNodeEditor';
import { TimelineEditor } from './components/TimelineEditor';
import { RenderModal } from './components/RenderModal';
import { ShortcutsModal } from './components/ShortcutsModal';
import { McpModal } from './components/McpModal';
import {
  OperatorSearchModal,
  type BlenderOperatorItem,
} from './components/OperatorSearchModal';
import {
  applyEditOperation,
  applyMeshModifiers,
  createPrimitiveGeometry,
  deserializeGeometry,
  serializeGeometry,
  type EditOperationType,
} from './engine/meshGeometry';
import {
  createArmatureObject,
  createCameraObject,
  createDefaultMaterial,
  createDefaultModifier,
  createEmptyObject,
  createLightObject,
  createMeshObject,
  createStartupSceneObjects,
  createStudioShowcaseObjects,
  INITIAL_RENDER_SETTINGS,
  INITIAL_TIMELINE_STATE,
  INITIAL_WORLD_SETTINGS,
} from './engine/scenePresets';
import { stepRigidBodyPhysics } from './engine/physicsSim';
import {
  getAllKeyframeFrames,
  removeKeyframe,
  upsertKeyframe,
} from './engine/animationMath';
import {
  exportProjectJson,
  exportSceneToGLB,
  exportSceneToOBJ,
  importMeshFile,
  type BlenderMobileProjectFile,
} from './engine/exporters';
import type {
  InteractionMode,
  LightKind,
  MaterialConfig,
  MeshPrimitiveType,
  MeshStats,
  ModifierType,
  ProceduralTextureType,
  PropertiesTab,
  RenderSettings,
  SceneObjectData,
  SerializedGeometry,
  ShadingMode,
  TimelineState,
  ToolType,
  WorkspaceTab,
  WorldSettings,
} from './types/blender';

const STORAGE_KEY = 'blender_mobile_scene_v1';

type MobileSheetTab = 'NONE' | 'OUTLINER' | 'PROPERTIES' | 'NODES' | 'TIMELINE';

function normalizeSceneObjects(raw: unknown): SceneObjectData[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const sanitized: SceneObjectData[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<SceneObjectData>;
    if (!obj.id || !obj.name || !obj.kind) continue;
    const defaultMat = createDefaultMaterial(obj.material?.name ?? `${obj.name} Mat`);
    sanitized.push({
      id: String(obj.id),
      name: String(obj.name),
      kind: obj.kind,
      collection: obj.collection ?? 'Scene Collection',
      visible: obj.visible ?? true,
      renderVisible: obj.renderVisible ?? true,
      locked: obj.locked ?? false,
      position: Array.isArray(obj.position) && obj.position.length === 3 ? obj.position : [0, 0, 0],
      rotation: Array.isArray(obj.rotation) && obj.rotation.length === 3 ? obj.rotation : [0, 0, 0],
      scale: Array.isArray(obj.scale) && obj.scale.length === 3 ? obj.scale : [1, 1, 1],
      meshType: obj.meshType,
      textContent: obj.textContent,
      customGeometry: obj.customGeometry,
      material: { ...defaultMat, ...(obj.material ?? {}) },
      modifiers: Array.isArray(obj.modifiers) ? obj.modifiers : [],
      light: obj.light,
      camera: obj.camera,
      bones: obj.bones,
      physics: obj.physics ?? { rigidBody: 'NONE', mass: 1.0, bounciness: 0.2, friction: 0.5, velocityY: 0 },
      trackToId: obj.trackToId,
      interpolation: obj.interpolation ?? 'BEZIER',
      keyframes: Array.isArray(obj.keyframes) ? obj.keyframes : [],
    });
  }
  return sanitized.length > 0 ? sanitized : null;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class BlenderErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error?.message || 'Unexpected viewport error' };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled by fallback UI
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="w-full h-dvh bg-[#1D1D1D] text-[#E6E6E6] flex items-center justify-center p-6">
          <div className="max-w-sm w-full bg-[#282828] border border-[#121212] rounded-[6px] p-4 space-y-3 text-center shadow-2xl">
            <h1 className="text-sm font-semibold text-[#E87D0D]">Blender Mobile Recovery</h1>
            <p className="text-xs text-[#C2C2C2]">{this.state.message}</p>
            <button
              type="button"
              onClick={() => {
                try {
                  localStorage.removeItem(STORAGE_KEY);
                } catch {
                  // ignore
                }
                window.location.reload();
              }}
              className="px-3 py-1.5 rounded-[4px] bg-[#4772B3] hover:bg-[#5886CC] text-white text-xs font-medium"
            >
              Reset Scene &amp; Reload
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function BlenderWorkspaceApp() {
  const viewportRef = useRef<Viewport3DHandle>(null);

  const [objects, setObjects] = useState<SceneObjectData[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        const normalized = normalizeSceneObjects(parsed?.objects);
        if (normalized) return normalized;
      }
    } catch {
      // Fallback to startup scene
    }
    return createStartupSceneObjects();
  });

  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const cube = objects.find((o) => o.kind === 'MESH');
    return cube?.id ?? objects[0]?.id ?? null;
  });

  const [world, setWorld] = useState<WorldSettings>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.world) return { ...INITIAL_WORLD_SETTINGS, ...parsed.world };
      }
    } catch {
      // ignore
    }
    return INITIAL_WORLD_SETTINGS;
  });

  const [renderSettings, setRenderSettings] = useState<RenderSettings>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.render) return { ...INITIAL_RENDER_SETTINGS, ...parsed.render };
      }
    } catch {
      // ignore
    }
    return INITIAL_RENDER_SETTINGS;
  });

  const [timeline, setTimeline] = useState<TimelineState>(INITIAL_TIMELINE_STATE);
  const [workspace, setWorkspace] = useState<WorkspaceTab>('Layout');
  const [interactionMode, setInteractionMode] = useState<InteractionMode>('OBJECT');
  const [shadingMode, setShadingMode] = useState<ShadingMode>('SOLID');
  const [activeTool, setActiveTool] = useState<ToolType>('MOVE');
  const [propertiesTab, setPropertiesTab] = useState<PropertiesTab>('OBJECT');
  const [cursorPosition, setCursorPosition] = useState<[number, number, number]>([0, 0, 0]);
  const [stats, setStats] = useState<MeshStats>({
    objects: 3,
    vertices: 0,
    edges: 0,
    faces: 0,
    triangles: 0,
  });

  const [showToolShelf, setShowToolShelf] = useState(true);
  const [showNPipeline, setShowNPipeline] = useState(false);
  const [mobileSheet, setMobileSheet] = useState<MobileSheetTab>('NONE');
  const [renderResult, setRenderResult] = useState<{
    url: string;
    timeMs: number;
  } | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [operatorSearchOpen, setOperatorSearchOpen] = useState(false);
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [mcpConnected, setMcpConnected] = useState(false);
  const [quadFullscreen, setQuadFullscreen] = useState(false);
  const [selectedUvData, setSelectedUvData] = useState<Float32Array | null>(null);

  // Undo / Redo History
  const [undoStack, setUndoStack] = useState<SceneObjectData[][]>([]);
  const [redoStack, setRedoStack] = useState<SceneObjectData[][]>([]);

  const commitObjects = useCallback(
    (updater: (prev: SceneObjectData[]) => SceneObjectData[], recordHistory = true) => {
      setObjects((prev) => {
        const next = updater(prev);
        if (recordHistory) {
          setUndoStack((u) => [...u.slice(-24), prev]);
          setRedoStack([]);
        }
        return next;
      });
    },
    []
  );

  // Persist to localStorage
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({ objects, world, render: renderSettings })
        );
      } catch {
        // Ignore storage quota errors on large custom sculpted meshes
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [objects, world, renderSettings]);

  // Refresh UV coordinates whenever selection or UV Editing workspace is active
  useEffect(() => {
    if (workspace === 'UV Editing' || mobileSheet === 'NODES') {
      const id = window.setTimeout(() => {
        const uvs = viewportRef.current?.getSelectedUvArray() ?? null;
        setSelectedUvData(uvs ? new Float32Array(uvs) : null);
      }, 60);
      return () => clearTimeout(id);
    }
  }, [workspace, mobileSheet, selectedId, objects]);

  const physicsActive = objects.some(
    (o) => (o.physics?.rigidBody ?? 'NONE') === 'ACTIVE'
  );

  // Animation Playback + Rigid-Body Physics Loop
  useEffect(() => {
    if (!timeline.isPlaying) return;
    const intervalMs = Math.max(24, Math.round(1000 / timeline.fps));
    const timer = window.setInterval(() => {
      setTimeline((prev) => {
        const nextFrame =
          prev.currentFrame >= prev.endFrame ? prev.startFrame : prev.currentFrame + 1;
        return { ...prev, currentFrame: nextFrame };
      });
      if (physicsActive) {
        setObjects((prev) => stepRigidBodyPhysics(prev, intervalMs / 1000));
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [timeline.isPlaying, timeline.fps, physicsActive]);

  // Workspace Switching Logic (Blender-authentic layouts)
  const handleSelectWorkspace = (ws: WorkspaceTab) => {
    setWorkspace(ws);
    if (ws === 'Layout') {
      setInteractionMode('OBJECT');
      setActiveTool('MOVE');
    } else if (ws === 'Modeling') {
      setInteractionMode('EDIT');
      setActiveTool('SELECT');
      setPropertiesTab('DATA');
    } else if (ws === 'Sculpting') {
      setInteractionMode('SCULPT');
      setActiveTool('SCULPT_DRAW');
      setShadingMode('SOLID');
    } else if (ws === 'UV Editing') {
      setInteractionMode('EDIT');
      setShadingMode('MATERIAL');
    } else if (ws === 'Texture Paint') {
      setInteractionMode('TEXTURE_PAINT');
      setActiveTool('PAINT_BRUSH');
      setShadingMode('MATERIAL');
      setPropertiesTab('MATERIAL');
    } else if (ws === 'Shading') {
      setInteractionMode('OBJECT');
      setShadingMode('MATERIAL');
      setPropertiesTab('MATERIAL');
    } else if (ws === 'Geometry Nodes') {
      setInteractionMode('OBJECT');
      setPropertiesTab('MODIFIERS');
    } else if (ws === 'Animation') {
      setInteractionMode('OBJECT');
      setPropertiesTab('OBJECT');
    } else if (ws === 'Rendering') {
      setInteractionMode('OBJECT');
      setShadingMode('RENDERED');
      setPropertiesTab('RENDER');
    } else if (ws === 'Compositing') {
      setInteractionMode('OBJECT');
      setShadingMode('RENDERED');
      setPropertiesTab('RENDER');
    }
  };

  const handleChangeMode = (mode: InteractionMode) => {
    setInteractionMode(mode);
    if (mode === 'SCULPT') {
      setActiveTool('SCULPT_DRAW');
    } else if (mode === 'EDIT') {
      setActiveTool('SELECT');
    } else if (mode === 'VERTEX_PAINT' || mode === 'TEXTURE_PAINT' || mode === 'WEIGHT_PAINT') {
      setActiveTool('PAINT_BRUSH');
    } else if (mode === 'POSE') {
      const arm = objects.find((o) => o.kind === 'ARMATURE');
      if (arm) {
        setSelectedId(arm.id);
        setPropertiesTab('DATA');
      }
      setActiveTool('ROTATE');
    } else {
      setActiveTool('MOVE');
    }
  };

  const selectedObject = objects.find((o) => o.id === selectedId) ?? null;

  const handleUpdateObject = useCallback(
    (id: string, patch: Partial<SceneObjectData>) => {
      commitObjects((prev) =>
        prev.map((obj) => {
          if (obj.id !== id) return obj;
          const updated = { ...obj, ...patch };
          if (
            timeline.autoKeying &&
            (patch.position || patch.rotation || patch.scale)
          ) {
            updated.keyframes = upsertKeyframe(updated.keyframes, {
              frame: timeline.currentFrame,
              position: updated.position,
              rotation: updated.rotation,
              scale: updated.scale,
            });
          }
          return updated;
        })
      );
    },
    [commitObjects, timeline.autoKeying, timeline.currentFrame]
  );

  const handleCommitSculptGeometry = useCallback(
    (id: string, geo: SerializedGeometry) => {
      commitObjects((prev) =>
        prev.map((obj) => (obj.id === id ? { ...obj, customGeometry: geo } : obj))
      );
    },
    [commitObjects]
  );

  const handleAddMesh = (
    type: MeshPrimitiveType,
    overrides?: { name?: string; position?: [number, number, number]; color?: string; text?: string }
  ) => {
    const labels: Record<MeshPrimitiveType, string> = {
      cube: 'Cube',
      uv_sphere: 'Sphere',
      ico_sphere: 'Icosphere',
      cylinder: 'Cylinder',
      cone: 'Cone',
      torus: 'Torus',
      plane: 'Plane',
      monkey: 'Suzanne',
      torus_knot: 'Torus Knot',
      grid: 'Grid',
      circle: 'Circle',
      curve_bezier: 'BezierCurve',
      text3d: 'Text',
      metaball: 'Metaball',
      grease_pencil: 'GPencilStroke',
    };
    const baseLabel = labels[type] ?? 'Mesh';
    const count = objects.filter((o) => o.name.startsWith(baseLabel)).length;
    const name =
      overrides?.name ??
      (count > 0 ? `${baseLabel}.${String(count).padStart(3, '0')}` : baseLabel);
    const spawnPos: [number, number, number] = overrides?.position ?? [
      cursorPosition[0],
      cursorPosition[1] + (type === 'plane' || type === 'grid' ? 0.02 : 1),
      cursorPosition[2],
    ];
    const newObj = createMeshObject(
      `obj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      type,
      spawnPos,
      overrides?.color ?? '#CCCCCC',
      overrides?.text
    );
    commitObjects((prev) => [...prev, newObj]);
    setSelectedId(newObj.id);
    setInteractionMode('OBJECT');
  };

  const handleAddLight = (type: LightKind) => {
    const newLight = createLightObject(
      `light_${Date.now()}`,
      `${type.charAt(0) + type.slice(1).toLowerCase()} Light`,
      type,
      [cursorPosition[0] + 2, cursorPosition[1] + 4, cursorPosition[2] + 2]
    );
    commitObjects((prev) => [...prev, newLight]);
    setSelectedId(newLight.id);
    setPropertiesTab('DATA');
  };

  const handleAddCamera = () => {
    const cam = createCameraObject(
      `cam_${Date.now()}`,
      `Camera.${objects.filter((o) => o.kind === 'CAMERA').length}`,
      [cursorPosition[0] + 5, cursorPosition[1] + 3.5, cursorPosition[2] + 5]
    );
    commitObjects((prev) => [...prev, cam]);
    setSelectedId(cam.id);
    setPropertiesTab('DATA');
  };

  const handleAddArmature = () => {
    const arm = createArmatureObject(
      `arm_${Date.now()}`,
      'Armature',
      [cursorPosition[0], cursorPosition[1], cursorPosition[2]]
    );
    commitObjects((prev) => [...prev, arm]);
    setSelectedId(arm.id);
    setPropertiesTab('DATA');
  };

  const handleAddEmpty = () => {
    const emp = createEmptyObject(
      `empty_${Date.now()}`,
      `Empty.${objects.filter((o) => o.kind === 'EMPTY').length}`,
      [cursorPosition[0], cursorPosition[1] + 1, cursorPosition[2]]
    );
    commitObjects((prev) => [...prev, emp]);
    setSelectedId(emp.id);
    setPropertiesTab('OBJECT');
  };

  const handleDuplicate = useCallback(
    (id: string) => {
      const target = objects.find((o) => o.id === id);
      if (!target) return;
      const copy: SceneObjectData = {
        ...JSON.parse(JSON.stringify(target)),
        id: `obj_dup_${Date.now()}`,
        name: `${target.name}.001`,
        position: [target.position[0] + 1.2, target.position[1], target.position[2]],
      };
      commitObjects((prev) => [...prev, copy]);
      setSelectedId(copy.id);
    },
    [objects, commitObjects]
  );

  const handleDelete = useCallback(
    (id: string) => {
      commitObjects((prev) => prev.filter((o) => o.id !== id));
      if (selectedId === id) {
        const remaining = objects.filter((o) => o.id !== id);
        setSelectedId(remaining[0]?.id ?? null);
      }
    },
    [objects, selectedId, commitObjects]
  );

  const handleAddModifier = (objId: string, type: ModifierType) => {
    const mod = createDefaultModifier(type, `mod_${Date.now()}`);
    commitObjects((prev) =>
      prev.map((obj) =>
        obj.id === objId ? { ...obj, modifiers: [...obj.modifiers, mod] } : obj
      )
    );
  };

  const handleUpdateModifier = (
    objId: string,
    modId: string,
    patch: Record<string, unknown>
  ) => {
    commitObjects((prev) =>
      prev.map((obj) => {
        if (obj.id !== objId) return obj;
        return {
          ...obj,
          modifiers: obj.modifiers.map((m) =>
            m.id === modId ? { ...m, ...patch } : m
          ),
        };
      })
    );
  };

  const handleRemoveModifier = (objId: string, modId: string) => {
    commitObjects((prev) =>
      prev.map((obj) =>
        obj.id === objId
          ? { ...obj, modifiers: obj.modifiers.filter((m) => m.id !== modId) }
          : obj
      )
    );
  };

  const handleApplyModifier = (objId: string, modId: string) => {
    commitObjects((prev) =>
      prev.map((obj) => {
        if (obj.id !== objId) return obj;
        const targetMod = obj.modifiers.find((m) => m.id === modId);
        if (!targetMod) return obj;
        const base = obj.customGeometry
          ? deserializeGeometry(obj.customGeometry)
          : createPrimitiveGeometry(obj.meshType ?? 'cube');
        const applied = applyMeshModifiers(base, [targetMod]);
        const serialized = serializeGeometry(applied);
        base.dispose();
        applied.dispose();
        return {
          ...obj,
          customGeometry: serialized,
          modifiers: obj.modifiers.filter((m) => m.id !== modId),
        };
      })
    );
  };

  const handleEditGeometryOp = (objId: string, op: EditOperationType) => {
    commitObjects((prev) =>
      prev.map((obj) => {
        if (obj.id !== objId || obj.kind !== 'MESH') return obj;
        const base = obj.customGeometry
          ? deserializeGeometry(obj.customGeometry)
          : createPrimitiveGeometry(obj.meshType ?? 'cube');
        const edited = applyEditOperation(base, op);
        const serialized = serializeGeometry(edited);
        base.dispose();
        edited.dispose();
        return { ...obj, customGeometry: serialized };
      })
    );
  };

  const handleUpdateMaterial = (id: string, patch: Partial<MaterialConfig>) => {
    commitObjects((prev) =>
      prev.map((obj) =>
        obj.id === id
          ? { ...obj, material: { ...obj.material, ...patch } }
          : obj
      )
    );
  };

  const handleInsertKeyframe = useCallback(() => {
    if (!selectedObject) return;
    handleUpdateObject(selectedObject.id, {
      keyframes: upsertKeyframe(selectedObject.keyframes, {
        frame: timeline.currentFrame,
        position: [...selectedObject.position],
        rotation: [...selectedObject.rotation],
        scale: [...selectedObject.scale],
      }),
    });
  }, [selectedObject, timeline.currentFrame, handleUpdateObject]);

  const handleDeleteKeyframe = useCallback(() => {
    if (!selectedObject) return;
    handleUpdateObject(selectedObject.id, {
      keyframes: removeKeyframe(selectedObject.keyframes, timeline.currentFrame),
    });
  }, [selectedObject, timeline.currentFrame, handleUpdateObject]);

  const handleUndo = useCallback(() => {
    setUndoStack((u) => {
      if (u.length === 0) return u;
      const last = u[u.length - 1];
      setRedoStack((r) => [...r, objects]);
      setObjects(last);
      return u.slice(0, -1);
    });
  }, [objects]);

  const handleRedo = useCallback(() => {
    setRedoStack((r) => {
      if (r.length === 0) return r;
      const next = r[r.length - 1];
      setUndoStack((u) => [...u, objects]);
      setObjects(next);
      return r.slice(0, -1);
    });
  }, [objects]);

  const handleRenderImage = useCallback(() => {
    const res = viewportRef.current?.renderCameraToDataUrl();
    if (res) {
      setRenderResult({ url: res.dataUrl, timeMs: res.timeMs });
    }
  }, []);

  const handleExportGLB = async () => {
    const grp = viewportRef.current?.getExportGroup();
    if (grp) {
      await exportSceneToGLB(grp);
    }
  };

  const handleExportOBJ = () => {
    const grp = viewportRef.current?.getExportGroup();
    if (grp) {
      exportSceneToOBJ(grp);
    }
  };

  const handleLoadProjectFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as BlenderMobileProjectFile;
      if (parsed.format === 'blender-mobile-project' && Array.isArray(parsed.objects)) {
        commitObjects(() => parsed.objects);
        if (parsed.world) setWorld(parsed.world);
        if (parsed.render) setRenderSettings(parsed.render);
        setSelectedId(parsed.objects[0]?.id ?? null);
      }
    } catch {
      // Ignore malformed JSON
    }
  };

  const handleImportMeshFile = async (file: File) => {
    try {
      const imported = await importMeshFile(file);
      if (imported.length > 0) {
        commitObjects((prev) => [...prev, ...imported]);
        setSelectedId(imported[0].id);
      }
    } catch {
      // Ignore malformed mesh file
    }
  };

  // Global Blender Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
      } else if (e.ctrlKey && e.key === ' ') {
        e.preventDefault();
        setQuadFullscreen((q) => !q);
      } else if (e.key === 'F3') {
        e.preventDefault();
        setOperatorSearchOpen((o) => !o);
      } else if (e.key === 'F12') {
        e.preventDefault();
        handleRenderImage();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        setInteractionMode((m) => (m === 'OBJECT' ? 'EDIT' : 'OBJECT'));
      } else if (e.key.toLowerCase() === 'g' && !e.ctrlKey) {
        setActiveTool('MOVE');
      } else if (e.key.toLowerCase() === 'r' && !e.ctrlKey) {
        setActiveTool('ROTATE');
      } else if (e.key.toLowerCase() === 's' && !e.ctrlKey) {
        setActiveTool('SCALE');
      } else if (e.key.toLowerCase() === 't') {
        setShowToolShelf((s) => !s);
      } else if (e.key.toLowerCase() === 'n') {
        setShowNPipeline((s) => !s);
      } else if (e.key.toLowerCase() === 'i') {
        handleInsertKeyframe();
      } else if (e.key === ' ') {
        e.preventDefault();
        setTimeline((t) => ({ ...t, isPlaying: !t.isPlaying }));
      } else if (e.shiftKey && e.key.toLowerCase() === 'd' && selectedId) {
        e.preventDefault();
        handleDuplicate(selectedId);
      } else if ((e.key === 'x' || e.key === 'Delete') && selectedId) {
        handleDelete(selectedId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    selectedId,
    handleUndo,
    handleRedo,
    handleRenderImage,
    handleInsertKeyframe,
    handleDuplicate,
    handleDelete,
  ]);

  // Sync live scene metadata to MCP bridge
  useEffect(() => {
    const t = window.setTimeout(() => {
      fetch('/api/mcp/scene-snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspace,
          interactionMode,
          shadingMode,
          selectedId,
          objects: objects.map((o) => ({
            id: o.id,
            name: o.name,
            kind: o.kind,
            meshType: o.meshType,
            position: o.position,
            rotation: o.rotation,
            scale: o.scale,
            modifiers: o.modifiers.map((m) => m.type),
            material: {
              baseColor: o.material.baseColor,
              metallic: o.material.metallic,
              roughness: o.material.roughness,
              proceduralTexture: o.material.proceduralTexture,
            },
          })),
        }),
      }).catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [objects, selectedId, workspace, interactionMode, shadingMode]);

  // Listen to live MCP SSE commands from /mcp (kept persistent across renders)
  const mcpCommandRef = useRef<(ev: MessageEvent) => void>(() => {});
  mcpCommandRef.current = (ev: MessageEvent) => {
    try {
      const msg = JSON.parse(ev.data) as {
        tool: string;
        args: Record<string, unknown>;
      };
      const { tool, args } = msg;

      if (tool === 'add_mesh') {
        const meshType = (args.type as MeshPrimitiveType) || 'cube';
        handleAddMesh(meshType, {
          name: typeof args.name === 'string' ? args.name : undefined,
          position: Array.isArray(args.position)
            ? (args.position as [number, number, number])
            : undefined,
          color: typeof args.color === 'string' ? args.color : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
        });
      } else if (tool === 'add_light') {
        handleAddLight(((args.lightType as LightKind) || 'POINT').toUpperCase() as LightKind);
      } else if (tool === 'add_camera') {
        handleAddCamera();
      } else if (tool === 'load_preset_scene') {
        if (args.preset === 'SUZANNE_SHOWCASE') {
          commitObjects(() => createStudioShowcaseObjects());
          setSelectedId('obj_suzanne');
          setShadingMode('MATERIAL');
          setInteractionMode('OBJECT');
        } else {
          commitObjects(() => createStartupSceneObjects());
          setSelectedId('obj_cube');
          setWorld(INITIAL_WORLD_SETTINGS);
          setTimeline(INITIAL_TIMELINE_STATE);
          setInteractionMode('OBJECT');
        }
      } else if (tool === 'switch_workspace') {
        if (typeof args.workspace === 'string') {
          handleSelectWorkspace(args.workspace as WorkspaceTab);
        }
        if (typeof args.interactionMode === 'string') {
          handleChangeMode(args.interactionMode as InteractionMode);
        }
        if (typeof args.shadingMode === 'string') {
          setShadingMode(args.shadingMode as ShadingMode);
        }
      } else if (tool === 'render_viewport') {
        handleRenderImage();
      } else if (tool === 'add_modifier') {
        const targetName = typeof args.target === 'string' ? args.target : null;
        const modType = ((args.type as string) || 'SUBSURF').toUpperCase() as ModifierType;
        commitObjects((prev) =>
          prev.map((o) => {
            const match = targetName
              ? o.name === targetName || o.id === targetName
              : o.id === selectedId;
            if (!match || o.kind !== 'MESH') return o;
            const mod = createDefaultModifier(modType, `mod_${Date.now()}`);
            if (typeof args.strength === 'number') mod.strength = args.strength;
            if (typeof args.levels === 'number') mod.levels = args.levels;
            if (typeof args.count === 'number') mod.count = args.count;
            return { ...o, modifiers: [...o.modifiers, mod] };
          })
        );
      } else if (tool === 'transform_object') {
        const targetName = typeof args.target === 'string' ? args.target : null;
        commitObjects((prev) =>
          prev.map((o) => {
            const match = targetName
              ? o.name === targetName || o.id === targetName
              : o.id === selectedId;
            if (!match) return o;
            return {
              ...o,
              position: Array.isArray(args.position)
                ? (args.position as [number, number, number])
                : o.position,
              rotation: Array.isArray(args.rotation)
                ? (args.rotation as [number, number, number])
                : o.rotation,
              scale: Array.isArray(args.scale)
                ? (args.scale as [number, number, number])
                : o.scale,
            };
          })
        );
      } else if (tool === 'update_material') {
        const targetName = typeof args.target === 'string' ? args.target : null;
        commitObjects((prev) =>
          prev.map((o) => {
            const match = targetName
              ? o.name === targetName || o.id === targetName
              : o.id === selectedId;
            if (!match) return o;
            return {
              ...o,
              material: {
                ...o.material,
                ...(typeof args.baseColor === 'string' ? { baseColor: args.baseColor } : {}),
                ...(typeof args.metallic === 'number' ? { metallic: args.metallic } : {}),
                ...(typeof args.roughness === 'number' ? { roughness: args.roughness } : {}),
                ...(typeof args.emissionStrength === 'number'
                  ? { emissionStrength: args.emissionStrength }
                  : {}),
                ...(typeof args.proceduralTexture === 'string'
                  ? { proceduralTexture: args.proceduralTexture as ProceduralTextureType }
                  : {}),
              },
            };
          })
        );
      } else if (tool === 'delete_object' && typeof args.target === 'string') {
        commitObjects((prev) =>
          prev.filter((o) => o.name !== args.target && o.id !== args.target)
        );
      }
    } catch {
      // Ignore malformed SSE payload
    }
  };

  useEffect(() => {
    const es = new EventSource('/api/mcp/events');
    es.addEventListener('connected', () => setMcpConnected(true));
    es.onerror = () => setMcpConnected(false);

    const onCommand = (ev: MessageEvent) => mcpCommandRef.current(ev);
    es.addEventListener('command', onCommand);
    return () => {
      es.removeEventListener('command', onCommand);
      es.close();
    };
  }, []);

  const allKeyFrames = getAllKeyframeFrames(objects);
  const selectedObjectHasKeyAtCurrent = Boolean(
    selectedObject?.keyframes.some((k) => k.frame === timeline.currentFrame)
  );

  const operatorItems: BlenderOperatorItem[] = [
    { id: 'op_cube', category: 'Add Mesh', label: 'Add Cube', shortcut: 'Shift+A', run: () => handleAddMesh('cube') },
    { id: 'op_monkey', category: 'Add Mesh', label: 'Add Suzanne Monkey', run: () => handleAddMesh('monkey') },
    { id: 'op_text', category: 'Add Mesh', label: 'Add 3D Text', run: () => handleAddMesh('text3d') },
    { id: 'op_showcase', category: 'Scene', label: 'Load Suzanne Showcase', run: () => {
      commitObjects(() => createStudioShowcaseObjects());
      setSelectedId('obj_suzanne');
      setShadingMode('MATERIAL');
      setInteractionMode('OBJECT');
    }},
    { id: 'op_subdivide', category: 'Mesh', label: 'Subdivide Selected Mesh', run: () => selectedId && handleEditGeometryOp(selectedId, 'SUBDIVIDE') },
    { id: 'op_extrude', category: 'Mesh', label: 'Extrude Top Faces', run: () => selectedId && handleEditGeometryOp(selectedId, 'EXTRUDE_TOP') },
    { id: 'op_render', category: 'Render', label: 'Render Camera Image', shortcut: 'F12', run: handleRenderImage },
    { id: 'op_frame', category: 'View', label: 'Frame Selected Object', shortcut: 'Numpad .', run: () => viewportRef.current?.frameSelected() },
    { id: 'op_expand', category: 'Window', label: quadFullscreen ? 'Restore Split Editors' : 'Expand 3D Viewport', shortcut: 'Ctrl+Space', run: () => setQuadFullscreen((q) => !q) },
    { id: 'op_mcp', category: 'Bridge', label: 'Open MCP AI Bridge Setup', run: () => setMcpModalOpen(true) },
    { id: 'op_sculpt', category: 'Workspace', label: 'Switch to Sculpting', run: () => handleSelectWorkspace('Sculpting') },
    { id: 'op_shading', category: 'Workspace', label: 'Switch to Shading Nodes', run: () => handleSelectWorkspace('Shading') },
    { id: 'op_geonodes', category: 'Workspace', label: 'Switch to Geometry Nodes', run: () => handleSelectWorkspace('Geometry Nodes') },
    { id: 'op_compositor', category: 'Workspace', label: 'Switch to Compositing', run: () => handleSelectWorkspace('Compositing') },
  ];

  const handleJumpKeyframe = (dir: -1 | 1) => {
    if (allKeyFrames.length === 0) return;
    if (dir === 1) {
      const next = allKeyFrames.find((f) => f > timeline.currentFrame);
      if (next !== undefined) setTimeline((t) => ({ ...t, currentFrame: next }));
    } else {
      const prev = [...allKeyFrames]
        .reverse()
        .find((f) => f < timeline.currentFrame);
      if (prev !== undefined) setTimeline((t) => ({ ...t, currentFrame: prev }));
    }
  };

  return (
    <div className="flex flex-col w-full h-dvh bg-[#1D1D1D] text-[#E6E6E6] overflow-hidden">
      {/* Top Menu & Workspaces Bar */}
      <TopBar
        activeWorkspace={workspace}
        onSelectWorkspace={handleSelectWorkspace}
        onNewStartupScene={() => {
          const fresh = createStartupSceneObjects();
          commitObjects(() => fresh);
          setSelectedId('obj_cube');
          setWorld(INITIAL_WORLD_SETTINGS);
          setTimeline(INITIAL_TIMELINE_STATE);
          setInteractionMode('OBJECT');
        }}
        onLoadShowcaseScene={() => {
          const showcase = createStudioShowcaseObjects();
          commitObjects(() => showcase);
          setSelectedId('obj_suzanne');
          setShadingMode('MATERIAL');
          setInteractionMode('OBJECT');
        }}
        onSaveProject={() => exportProjectJson(objects, world, renderSettings)}
        onLoadProjectFile={handleLoadProjectFile}
        onImportMeshFile={handleImportMeshFile}
        onExportGLB={handleExportGLB}
        onExportOBJ={handleExportOBJ}
        onUndo={handleUndo}
        onRedo={handleRedo}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        onRenderImage={handleRenderImage}
        onOpenShortcutsModal={() => setShortcutsOpen(true)}
        onOpenOperatorSearch={() => setOperatorSearchOpen(true)}
        onOpenMcpModal={() => setMcpModalOpen(true)}
        mcpConnected={mcpConnected}
        quadFullscreen={quadFullscreen}
        onToggleFullscreenViewport={() => setQuadFullscreen((q) => !q)}
      />

      {/* Main Editor Grid */}
      <div className="flex-1 flex min-h-0 overflow-hidden bg-[#121212] p-[2px] gap-[2px]">
        {/* Left/Center Main Viewport + Workspace Bottom/Side Split */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 gap-[2px]">
          <div className="flex-1 flex min-h-0 gap-[2px]">
            {/* UV Editing Workspace: Left UV Image Editor */}
            {!quadFullscreen && workspace === 'UV Editing' && (
              <div className="hidden md:block w-[36%] min-w-[260px] h-full rounded-[3px] overflow-hidden border border-[#141414]">
                <ShaderNodeEditor
                  selectedObject={selectedObject}
                  onUpdateMaterial={handleUpdateMaterial}
                  onEditGeometryOp={handleEditGeometryOp}
                  mode="UV"
                  uvPoints={selectedUvData}
                />
              </div>
            )}

            {/* Primary 3D Viewport */}
            <div className="flex-1 min-w-0 min-h-0 rounded-[3px] overflow-hidden border border-[#141414]">
              <Viewport3D
                ref={viewportRef}
                objects={objects}
                selectedId={selectedId}
                interactionMode={interactionMode}
                shadingMode={shadingMode}
                activeTool={activeTool}
                world={world}
                renderSettings={renderSettings}
                currentFrame={timeline.currentFrame}
                isPlaying={timeline.isPlaying}
                physicsActive={physicsActive}
                showToolShelf={showToolShelf}
                showNPipeline={showNPipeline}
                onToggleToolShelf={() => setShowToolShelf((s) => !s)}
                onToggleNPipeline={() => setShowNPipeline((s) => !s)}
                onSelectObject={(id) => setSelectedId(id)}
                onChangeMode={handleChangeMode}
                onChangeShading={setShadingMode}
                onChangeTool={setActiveTool}
                onUpdateObject={handleUpdateObject}
                onCommitSculptGeometry={handleCommitSculptGeometry}
                onAddMesh={handleAddMesh}
                onAddLight={handleAddLight}
                onAddCamera={handleAddCamera}
                onAddArmature={handleAddArmature}
                onAddEmpty={handleAddEmpty}
                onEditGeometryOp={handleEditGeometryOp}
                onUpdateWorld={(patch) => setWorld((w) => ({ ...w, ...patch }))}
                onStatsChange={setStats}
                onSetCursorPosition={setCursorPosition}
                cursorPosition={cursorPosition}
              />
            </div>
          </div>

          {/* Desktop Bottom Split: Node Editor (Shading / Geometry / Compositor) or Timeline */}
          {!quadFullscreen &&
            (workspace === 'Shading' ||
            workspace === 'Geometry Nodes' ||
            workspace === 'Compositing' ? (
              <div className="hidden md:block h-[240px] rounded-[3px] overflow-hidden border border-[#141414] shrink-0">
                <ShaderNodeEditor
                  selectedObject={selectedObject}
                  onUpdateMaterial={handleUpdateMaterial}
                  onEditGeometryOp={handleEditGeometryOp}
                  onAddModifier={handleAddModifier}
                  renderSettings={renderSettings}
                  onUpdateRender={(patch) =>
                    setRenderSettings((r) => ({ ...r, ...patch }))
                  }
                  mode={
                    workspace === 'Geometry Nodes'
                      ? 'GEOMETRY'
                      : workspace === 'Compositing'
                      ? 'COMPOSITOR'
                      : 'SHADER'
                  }
                />
              </div>
            ) : (
              <div
                className={`hidden md:block rounded-[3px] overflow-hidden border border-[#141414] shrink-0 ${
                  workspace === 'Animation' ? 'h-[160px]' : 'h-[82px]'
                }`}
              >
                <TimelineEditor
                  timeline={timeline}
                  keyframeFrames={allKeyFrames}
                  selectedObjectHasKeyAtCurrent={selectedObjectHasKeyAtCurrent}
                  selectedInterpolation={selectedObject?.interpolation ?? 'BEZIER'}
                  onChangeInterpolation={(interp) =>
                    selectedObject &&
                    handleUpdateObject(selectedObject.id, { interpolation: interp })
                  }
                  onUpdateTimeline={(patch) =>
                    setTimeline((t) => ({ ...t, ...patch }))
                  }
                  onInsertKeyframe={handleInsertKeyframe}
                  onDeleteKeyframe={handleDeleteKeyframe}
                  onJumpKeyframe={handleJumpKeyframe}
                />
              </div>
            ))}
        </div>

        {/* Desktop Right Split: Outliner (Top) + Properties Editor (Bottom) */}
        {!quadFullscreen && (
          <aside className="hidden md:flex flex-col w-[312px] shrink-0 gap-[2px] min-h-0">
            <div className="h-[34%] min-h-[150px] rounded-[3px] overflow-hidden border border-[#141414]">
              <OutlinerPanel
                objects={objects}
                selectedId={selectedId}
                onSelect={(id) => setSelectedId(id)}
                onToggleVisible={(id) => {
                  const target = objects.find((o) => o.id === id);
                  if (target) handleUpdateObject(id, { visible: !target.visible });
                }}
                onToggleRenderVisible={(id) => {
                  const target = objects.find((o) => o.id === id);
                  if (target)
                    handleUpdateObject(id, { renderVisible: !target.renderVisible });
                }}
                onDuplicate={handleDuplicate}
                onDelete={handleDelete}
                onRename={(id, name) => handleUpdateObject(id, { name })}
                onAddQuickCube={() => handleAddMesh('cube')}
              />
            </div>

            <div className="flex-1 min-h-0 rounded-[3px] overflow-hidden border border-[#141414]">
              <PropertiesPanel
                activeTab={propertiesTab}
                onChangeTab={setPropertiesTab}
                selectedObject={selectedObject}
                objects={objects}
                onUpdateObject={handleUpdateObject}
                onAddModifier={handleAddModifier}
                onUpdateModifier={handleUpdateModifier}
                onRemoveModifier={handleRemoveModifier}
                onApplyModifier={handleApplyModifier}
                onEditGeometryOp={handleEditGeometryOp}
                world={world}
                onUpdateWorld={(patch) => setWorld((w) => ({ ...w, ...patch }))}
                render={renderSettings}
                onUpdateRender={(patch) =>
                  setRenderSettings((r) => ({ ...r, ...patch }))
                }
                onRenderImage={handleRenderImage}
                onExportGLB={handleExportGLB}
                onExportOBJ={handleExportOBJ}
              />
            </div>
          </aside>
        )}
      </div>

      {/* Mobile Slide-Up Inspector Sheet (visible only on <768px when open) */}
      {mobileSheet !== 'NONE' && (
        <div className="md:hidden fixed inset-x-0 bottom-[52px] h-[44vh] z-30 bg-[#282828] border-t-2 border-[#E87D0D] shadow-2xl flex flex-col">
          <div className="h-[28px] px-3 bg-[#1F1F1F] border-b border-[#121212] flex items-center justify-between text-[11px] shrink-0">
            <span className="font-semibold text-[#E8E8E8]">
              {mobileSheet === 'OUTLINER'
                ? 'Scene Outliner'
                : mobileSheet === 'PROPERTIES'
                ? 'Properties Editor'
                : mobileSheet === 'NODES'
                ? 'Shader Nodes & UV'
                : 'Timeline & Keyframes'}
            </span>
            <button
              type="button"
              onClick={() => setMobileSheet('NONE')}
              aria-label="Collapse Mobile Panel"
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-[#333333] text-[#E0E0E0]"
            >
              <ChevronDown className="w-3.5 h-3.5" />
              <span>Hide</span>
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-hidden">
            {mobileSheet === 'OUTLINER' && (
              <OutlinerPanel
                objects={objects}
                selectedId={selectedId}
                onSelect={(id) => setSelectedId(id)}
                onToggleVisible={(id) => {
                  const target = objects.find((o) => o.id === id);
                  if (target) handleUpdateObject(id, { visible: !target.visible });
                }}
                onToggleRenderVisible={(id) => {
                  const target = objects.find((o) => o.id === id);
                  if (target)
                    handleUpdateObject(id, {
                      renderVisible: !target.renderVisible,
                    });
                }}
                onDuplicate={handleDuplicate}
                onDelete={handleDelete}
                onRename={(id, name) => handleUpdateObject(id, { name })}
                onAddQuickCube={() => handleAddMesh('cube')}
              />
            )}
            {mobileSheet === 'PROPERTIES' && (
              <PropertiesPanel
                activeTab={propertiesTab}
                onChangeTab={setPropertiesTab}
                selectedObject={selectedObject}
                objects={objects}
                onUpdateObject={handleUpdateObject}
                onAddModifier={handleAddModifier}
                onUpdateModifier={handleUpdateModifier}
                onRemoveModifier={handleRemoveModifier}
                onApplyModifier={handleApplyModifier}
                onEditGeometryOp={handleEditGeometryOp}
                world={world}
                onUpdateWorld={(patch) => setWorld((w) => ({ ...w, ...patch }))}
                render={renderSettings}
                onUpdateRender={(patch) =>
                  setRenderSettings((r) => ({ ...r, ...patch }))
                }
                onRenderImage={handleRenderImage}
                onExportGLB={handleExportGLB}
                onExportOBJ={handleExportOBJ}
              />
            )}
            {mobileSheet === 'NODES' && (
              <ShaderNodeEditor
                selectedObject={selectedObject}
                onUpdateMaterial={handleUpdateMaterial}
                onEditGeometryOp={handleEditGeometryOp}
                onAddModifier={handleAddModifier}
                renderSettings={renderSettings}
                onUpdateRender={(patch) =>
                  setRenderSettings((r) => ({ ...r, ...patch }))
                }
                mode={
                  workspace === 'UV Editing'
                    ? 'UV'
                    : workspace === 'Geometry Nodes'
                    ? 'GEOMETRY'
                    : workspace === 'Compositing'
                    ? 'COMPOSITOR'
                    : 'SHADER'
                }
                uvPoints={selectedUvData}
              />
            )}
            {mobileSheet === 'TIMELINE' && (
              <TimelineEditor
                timeline={timeline}
                keyframeFrames={allKeyFrames}
                selectedObjectHasKeyAtCurrent={selectedObjectHasKeyAtCurrent}
                selectedInterpolation={selectedObject?.interpolation ?? 'BEZIER'}
                onChangeInterpolation={(interp) =>
                  selectedObject &&
                  handleUpdateObject(selectedObject.id, { interpolation: interp })
                }
                onUpdateTimeline={(patch) =>
                  setTimeline((t) => ({ ...t, ...patch }))
                }
                onInsertKeyframe={handleInsertKeyframe}
                onDeleteKeyframe={handleDeleteKeyframe}
                onJumpKeyframe={handleJumpKeyframe}
              />
            )}
          </div>
        </div>
      )}

      {/* Mobile Bottom Ergonomic Dock Bar (<= 52px high, <15% viewport sticky cap) */}
      <nav
        aria-label="Mobile Blender Editors"
        className="md:hidden h-[52px] bg-[#1D1D1D] border-t border-[#111111] grid grid-cols-5 items-center shrink-0 z-40"
      >
        {(
          [
            ['NONE', 'Viewport', <Box className="w-4 h-4" key="v" />],
            ['OUTLINER', 'Outliner', <Layers className="w-4 h-4" key="o" />],
            ['PROPERTIES', 'Props', <Sliders className="w-4 h-4" key="p" />],
            ['NODES', 'Nodes', <Network className="w-4 h-4" key="n" />],
            ['TIMELINE', 'Timeline', <Clock className="w-4 h-4" key="t" />],
          ] as Array<[MobileSheetTab, string, React.ReactNode]>
        ).map(([tab, label, icon]) => {
          const active = mobileSheet === tab;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => setMobileSheet(active && tab !== 'NONE' ? 'NONE' : tab)}
              className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors ${
                active
                  ? 'text-[#E87D0D] bg-[#282828]'
                  : 'text-[#BDBDBD] hover:text-white'
              }`}
            >
              {icon}
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Desktop Authentic Blender Bottom Status Bar */}
      <footer className="hidden md:flex h-[22px] bg-[#1D1D1D] border-t border-[#111111] px-3 items-center justify-between text-[10px] text-[#A2A2A2] shrink-0">
        <div className="flex items-center gap-3 truncate">
          <span>LMB: Select</span>
          <span>·</span>
          <span>Drag: Orbit</span>
          <span>·</span>
          <span>G / R / S: Transform</span>
          <span>·</span>
          <span>Tab: Edit Mode</span>
          <span>·</span>
          <span>I: Keyframe</span>
          <span>·</span>
          <span>F12: Render</span>
        </div>
        <div className="flex items-center gap-3 font-mono tabular-nums shrink-0">
          <span>Objects: {stats.objects}</span>
          <span>|</span>
          <span>Verts: {stats.vertices.toLocaleString()}</span>
          <span>|</span>
          <span>Faces: {stats.faces.toLocaleString()}</span>
          <span>|</span>
          <span>Tris: {stats.triangles.toLocaleString()}</span>
          <span>|</span>
          <span className="text-[#E87D0D]">Blender Mobile 4.3</span>
        </div>
      </footer>

      {/* Render Result Dialog & Shortcuts Dialog */}
      <RenderModal
        imageUrl={renderResult?.url ?? null}
        renderTimeMs={renderResult?.timeMs ?? 0}
        renderSettings={renderSettings}
        onClose={() => setRenderResult(null)}
      />

      <ShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />

      <OperatorSearchModal
        open={operatorSearchOpen}
        operators={operatorItems}
        onClose={() => setOperatorSearchOpen(false)}
      />

      <McpModal
        open={mcpModalOpen}
        sseConnected={mcpConnected}
        onClose={() => setMcpModalOpen(false)}
      />
    </div>
  );
}

export default function App() {
  return (
    <BlenderErrorBoundary>
      <BlenderWorkspaceApp />
    </BlenderErrorBoundary>
  );
}
