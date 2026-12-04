import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

interface BunFile extends Blob {
  exists(): Promise<boolean>;
}

declare const Bun: {
  file(path: string): BunFile;
  serve(options: {
    fetch(request: Request): Promise<Response>;
    hostname: string;
    port: number;
  }): void;
};

type Environment = Record<string, string | undefined>;

const requireEnvironmentValue = (environment: Environment, key: string): string => {
  const value = environment[key]?.trim();
  if (!value) {
    throw new Error(`${key} is required.`);
  }
  return value;
};

const normalizeHttpUrl = (value: string, key: string): string => {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${key} must be an HTTP(S) URL.`);
  }
  return url.toString().replace(/\/$/, '');
};

export const buildRuntimeConfigScript = (environment: Environment): string => {
  const backendUrl = normalizeHttpUrl(
    requireEnvironmentValue(environment, 'NOUS_BACKEND_PUBLIC_URL'),
    'NOUS_BACKEND_PUBLIC_URL'
  );
  const runtimeConfig = {
    authMode: 'supabase',
    backendUrl,
    supabaseAnonKey: requireEnvironmentValue(environment, 'NOUS_SUPABASE_ANON_KEY'),
    supabaseUrl: normalizeHttpUrl(
      requireEnvironmentValue(environment, 'NOUS_SUPABASE_PUBLIC_URL'),
      'NOUS_SUPABASE_PUBLIC_URL'
    ),
  };

  return `globalThis.__NOUS_RUNTIME_CONFIG__ = Object.freeze(${JSON.stringify(runtimeConfig)});\nglobalThis.__NOUS_SERVER_CONFIG__ = Object.freeze({backendUrl: ${JSON.stringify(backendUrl)}});\n`;
};

export const resolveStaticFilePath = (
  publicDirectory: string,
  requestPath: string
): string | null => {
  let relativePath: string;
  try {
    relativePath = decodeURIComponent(requestPath).replace(/^[/\\]+/, '') || 'index.html';
  } catch {
    return null;
  }

  const resolvedPublicDirectory = resolve(publicDirectory);
  const filePath = resolve(resolvedPublicDirectory, relativePath);
  return filePath === resolvedPublicDirectory ||
    filePath.startsWith(`${resolvedPublicDirectory}${sep}`)
    ? filePath
    : null;
};

export const getFrontendApiMisrouteResponse = (requestPath: string): Response | null => {
  if (requestPath !== '/api' && !requestPath.startsWith('/api/')) return null;

  return Response.json(
    {
      success: false,
      error: 'API requests must use the configured backend URL.',
    },
    {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
};

const viteAssetHashSuffix = /-[a-zA-Z0-9_-]{8,}\.[a-z0-9]+$/u;

const copyRetainedAsset = (sourcePath: string, destinationPath: string): void => {
  if (viteAssetHashSuffix.test(destinationPath)) {
    const retained = statSync(destinationPath, { throwIfNoEntry: false });
    if (retained?.isFile() && retained.size === statSync(sourcePath).size) return;
  }

  const temporaryPath = resolve(dirname(destinationPath), `.${randomUUID()}.tmp`);
  try {
    copyFileSync(sourcePath, temporaryPath);
    renameSync(temporaryPath, destinationPath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
};

const cacheAssetDirectory = (sourceDirectory: string, destinationDirectory: string): void => {
  mkdirSync(destinationDirectory, { recursive: true });
  for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
    const sourcePath = resolve(sourceDirectory, entry.name);
    const destinationPath = resolve(destinationDirectory, entry.name);
    if (entry.isDirectory()) {
      cacheAssetDirectory(sourcePath, destinationPath);
    } else {
      copyRetainedAsset(sourcePath, destinationPath);
    }
  }
};

export const cacheFrontendAssets = (publicDirectory: string, assetDirectory: string): void => {
  // ponytail: hashed assets are retained without pruning; add an approved retention policy when storage needs it.
  cacheAssetDirectory(resolve(publicDirectory, 'assets'), assetDirectory);
};

// Use the same request budget as the Compose health probes.
const healthRequestTimeoutMs = 5_000;

export async function frontendHealth(
  method: string,
  backendHealthUrl: string | undefined,
  request = fetch
): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' };
  if (method === 'HEAD') return new Response(null, { headers });

  if (backendHealthUrl) {
    try {
      const response = await request(backendHealthUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(healthRequestTimeoutMs),
      });
      if (response.ok) {
        const body: unknown = await response.json();
        if (
          body &&
          typeof body === 'object' &&
          'commit' in body &&
          typeof body.commit === 'string' &&
          /^[0-9a-f]{40}$/u.test(body.commit)
        ) {
          return Response.json({ status: 'ok', commit: body.commit }, { headers });
        }
      }
    } catch {
      // Frontend readiness is independent of the backend release lookup.
    }
  }
  return Response.json({ status: 'ok' }, { headers });
}

export const createFrontendRequestHandler = ({
  publicDirectory,
  assetDirectory,
  runtimeConfigScript,
  backendHealthUrl,
  openFile = path => Bun.file(path),
}: {
  publicDirectory: string;
  assetDirectory?: string;
  runtimeConfigScript: string;
  backendHealthUrl?: string;
  openFile?: (path: string) => BunFile;
}): ((request: Request) => Promise<Response>) => {
  const indexPath = resolve(publicDirectory, 'index.html');
  const assetPathPrefix = `${resolve(publicDirectory, 'assets')}${sep}`;
  const immutable = { 'Cache-Control': 'public, max-age=31536000, immutable' };
  const revalidate = { 'Cache-Control': 'no-cache' };

  const serveStaticFile = async (requestPath: string): Promise<Response | null> => {
    const filePath = resolveStaticFilePath(publicDirectory, requestPath);
    if (filePath) {
      const file = openFile(filePath);
      if (await file.exists()) {
        if (filePath.startsWith(assetPathPrefix) && viteAssetHashSuffix.test(filePath)) {
          return new Response(file, { headers: immutable });
        }
        const headers = filePath === indexPath ? revalidate : undefined;
        return new Response(file, { headers });
      }
    }

    if (!assetDirectory || !requestPath.startsWith('/assets/')) return null;
    const retainedPath = resolveStaticFilePath(
      assetDirectory,
      requestPath.slice('/assets/'.length)
    );
    if (!retainedPath) return null;
    const retainedFile = openFile(retainedPath);
    const headers = viteAssetHashSuffix.test(retainedPath) ? immutable : undefined;
    return (await retainedFile.exists()) ? new Response(retainedFile, { headers }) : null;
  };

  return async request => {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return frontendHealth(request.method, backendHealthUrl);
    }
    if (url.pathname === '/config.js') {
      return new Response(runtimeConfigScript, {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/javascript; charset=utf-8',
        },
      });
    }

    const apiMisrouteResponse = getFrontendApiMisrouteResponse(url.pathname);
    if (apiMisrouteResponse) return apiMisrouteResponse;

    const file = await serveStaticFile(url.pathname);
    if (file) return file;

    const acceptsHtml = request.headers.get('accept')?.includes('text/html');
    return acceptsHtml
      ? new Response(openFile(indexPath), { headers: revalidate })
      : new Response('Not found', { status: 404 });
  };
};

const startServer = (environment: Environment = process.env): void => {
  const publicDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../../apps/web/dist');
  const runtimeConfigScript = buildRuntimeConfigScript(environment);
  const assetDirectory = environment.FRONTEND_ASSET_ROOT?.trim();
  if (assetDirectory) cacheFrontendAssets(publicDirectory, assetDirectory);
  const port = Number.parseInt(environment.FRONTEND_PORT || '8080', 10);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error('FRONTEND_PORT must be a positive integer.');
  }

  Bun.serve({
    hostname: '0.0.0.0',
    port,
    fetch: createFrontendRequestHandler({
      publicDirectory,
      assetDirectory,
      runtimeConfigScript,
      backendHealthUrl: environment.NOUS_BACKEND_HEALTH_URL,
    }),
  });
};

if (import.meta.main) {
  try {
    startServer();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Frontend startup failed.';
    process.stderr.write(`[frontend] ${message}\n`);
    process.exit(1);
  }
}
