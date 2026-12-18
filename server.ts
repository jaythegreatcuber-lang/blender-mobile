import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface McpActivityItem {
  id: string;
  timestamp: string;
  method: string;
  tool?: string;
  status: 'ok' | 'error';
  summary: string;
}

interface SceneSnapshot {
  updatedAt: string;
  workspace: string;
  interactionMode: string;
  shadingMode: string;
  selectedId: string | null;
  objects: Array<Record<string, unknown>>;
}

const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'get_scene_info',
    description: 'Inspect current Blender Mobile scene objects, active selection, mode, and shading.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'add_mesh',
    description: 'Spawn a 3D primitive mesh (cube, uv_sphere, ico_sphere, cylinder, cone, torus, plane, monkey, torus_knot, grid, circle, curve_bezier, text3d, metaball, grease_pencil).',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string' },
        name: { type: 'string' },
        position: { type: 'array', items: { type: 'number' } },
        color: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['type'],
    },
  },
  {
    name: 'add_light',
    description: 'Add a POINT, SUN, SPOT, or AREA light to the scene.',
    inputSchema: {
      type: 'object',
      properties: {
        lightType: { type: 'string' },
        name: { type: 'string' },
        position: { type: 'array', items: { type: 'number' } },
        color: { type: 'string' },
        energy: { type: 'number' },
      },
    },
  },
  {
    name: 'add_camera',
    description: 'Add a Blender camera object to the scene.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        position: { type: 'array', items: { type: 'number' } },
      },
    },
  },
  {
    name: 'transform_object',
    description: 'Set position, rotation (degrees), or scale on a named or selected scene object.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        position: { type: 'array', items: { type: 'number' } },
        rotation: { type: 'array', items: { type: 'number' } },
        scale: { type: 'array', items: { type: 'number' } },
      },
    },
  },
  {
    name: 'update_material',
    description: 'Modify Principled BSDF material properties on an object.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        baseColor: { type: 'string' },
        metallic: { type: 'number' },
        roughness: { type: 'number' },
        proceduralTexture: { type: 'string' },
        emissionStrength: { type: 'number' },
      },
    },
  },
  {
    name: 'add_modifier',
    description: 'Append a non-destructive modifier (SUBSURF, MIRROR, ARRAY, BEVEL, WIREFRAME, DISPLACE, DECIMATE, SOLIDIFY, SIMPLE_DEFORM, WAVE).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        type: { type: 'string' },
        strength: { type: 'number' },
        levels: { type: 'number' },
        count: { type: 'number' },
      },
      required: ['type'],
    },
  },
  {
    name: 'delete_object',
    description: 'Remove an object from the scene by name or ID.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'load_preset_scene',
    description: 'Reset scene to STARTUP (Default Cube) or SUZANNE_SHOWCASE.',
    inputSchema: {
      type: 'object',
      properties: {
        preset: { type: 'string', enum: ['STARTUP', 'SUZANNE_SHOWCASE'] },
      },
      required: ['preset'],
    },
  },
  {
    name: 'switch_workspace',
    description: 'Switch active Blender workspace, interaction mode, or viewport shading.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        interactionMode: { type: 'string' },
        shadingMode: { type: 'string' },
      },
    },
  },
  {
    name: 'render_viewport',
    description: 'Trigger F12 camera render in the active Blender Mobile viewport.',
    inputSchema: {
      type: 'object',
      properties: {
        openModal: { type: 'boolean' },
      },
    },
  },
];

const sseClients = new Set<Response>();
const activityLog: McpActivityItem[] = [];
let latestSnapshot: SceneSnapshot = {
  updatedAt: new Date().toISOString(),
  workspace: 'Layout',
  interactionMode: 'OBJECT',
  shadingMode: 'SOLID',
  selectedId: 'obj_cube',
  objects: [
    { id: 'obj_camera', name: 'Camera', kind: 'CAMERA' },
    { id: 'obj_cube', name: 'Cube', kind: 'MESH', meshType: 'cube' },
    { id: 'obj_light', name: 'Light', kind: 'LIGHT' },
  ],
};

function recordActivity(item: Omit<McpActivityItem, 'id' | 'timestamp'>): void {
  activityLog.unshift({
    id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    ...item,
  });
  if (activityLog.length > 40) {
    activityLog.length = 40;
  }
}

function broadcastMcpCommand(tool: string, args: Record<string, unknown>): void {
  const payload = JSON.stringify({
    id: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    tool,
    args,
    timestamp: new Date().toISOString(),
  });
  for (const client of sseClients) {
    try {
      client.write(`event: command\ndata: ${payload}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'blender-mobile', connectedViewports: sseClients.size });
  });

  app.get('/api/mcp/status', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      connectedViewports: sseClients.size,
      authRequired: false,
      tools: MCP_TOOLS,
      activity: activityLog,
    });
  });

  app.post('/api/mcp/scene-snapshot', (req: Request, res: Response) => {
    const body = req.body as Partial<SceneSnapshot>;
    latestSnapshot = {
      updatedAt: new Date().toISOString(),
      workspace: body.workspace ?? latestSnapshot.workspace,
      interactionMode: body.interactionMode ?? latestSnapshot.interactionMode,
      shadingMode: body.shadingMode ?? latestSnapshot.shadingMode,
      selectedId: body.selectedId ?? null,
      objects: Array.isArray(body.objects) ? body.objects : latestSnapshot.objects,
    };
    res.json({ ok: true });
  });

  app.get('/api/mcp/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ connectedViewports: sseClients.size })}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.get('/mcp', (_req: Request, res: Response) => {
    res.json({
      name: 'blender-mobile-mcp',
      protocolVersion: '2024-11-05',
      transport: 'jsonrpc-http',
      tools: MCP_TOOLS.map((t) => t.name),
      connectedViewports: sseClients.size,
    });
  });

  app.post('/mcp', (req: Request, res: Response) => {
    const body = req.body as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    const id = body?.id ?? null;
    const method = body?.method ?? '';

    if (method === 'initialize') {
      recordActivity({ method, status: 'ok', summary: 'Client initialized MCP session' });
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'blender-mobile-mcp', version: '1.0.0' },
        },
      });
      return;
    }

    if (method === 'notifications/initialized' || method === 'ping') {
      res.json({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      recordActivity({ method, status: 'ok', summary: `Listed ${MCP_TOOLS.length} tools` });
      res.json({
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const params = body?.params ?? {};
      const toolName = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const knownTool = MCP_TOOLS.find((t) => t.name === toolName);

      if (!knownTool) {
        recordActivity({
          method,
          tool: toolName,
          status: 'error',
          summary: `Unknown tool: ${toolName}`,
        });
        res.status(400).json({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown MCP tool: ${toolName}` },
        });
        return;
      }

      if (toolName === 'get_scene_info') {
        recordActivity({
          method,
          tool: toolName,
          status: 'ok',
          summary: `Returned ${latestSnapshot.objects.length} scene object(s)`,
        });
        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(latestSnapshot, null, 2) }],
          },
        });
        return;
      }

      broadcastMcpCommand(toolName, args);
      const summary = `${toolName}(${JSON.stringify(args).slice(0, 90)})`;
      recordActivity({ method, tool: toolName, status: 'ok', summary });

      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                dispatchedToViewports: sseClients.size,
                tool: toolName,
                arguments: args,
              }),
            },
          ],
        },
      });
      return;
    }

    recordActivity({ method, status: 'error', summary: `Unsupported method: ${method}` });
    res.status(400).json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Blender Mobile server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Blender Mobile server:', err);
  process.exit(1);
});
