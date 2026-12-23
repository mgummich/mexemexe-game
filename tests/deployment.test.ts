import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The static host's headers are a control with no other test behind it: `npm run verify` serves
 * `dist/` through Vite's preview server, and the nginx image is built at release time, so a
 * deleted `add_header` would ship silently. Phase 80 added them (docs/THREAT_MODEL.md TM-15);
 * this is what notices if they leave.
 *
 * The CSP itself was exercised against the built app in a browser with these exact headers — the
 * app boots, deals and plays a turn with no refusal and no missing asset. That evidence lives in
 * docs/ROADMAP_STATUS.json; a browser run cannot be cheap enough to keep here.
 */
describe('nginx.conf keeps the headers the threat model relies on', () => {
  const conf = fs.readFileSync('nginx.conf', 'utf8');
  const header = (name: string): string | null => {
    const m = conf.match(new RegExp(`add_header\\s+${name}\\s+"([^"]*)"\\s+always;`, 'i'));
    return m?.[1] ?? null;
  };

  it('serves a content security policy with no script escape hatch', () => {
    const csp = header('Content-Security-Policy');
    expect(csp, 'Content-Security-Policy add_header').not.toBeNull();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    // 'unsafe-inline' is allowed for style only (the inline boot stylesheet and the overlay
    // plates); a script-src that gains it, or any 'unsafe-eval', is a regression.
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp?.match(/script-src[^;]*/)?.[0]).not.toContain("'unsafe-inline'");
  });

  it('sets nosniff, no referrer and denies framing', () => {
    expect(header('X-Content-Type-Options')).toBe('nosniff');
    expect(header('Referrer-Policy')).toBe('no-referrer');
    expect(header('X-Frame-Options')).toBe('DENY');
  });

  it('still logs no access lines — the privacy decision this file exists for', () => {
    expect(conf).toMatch(/access_log\s+off;/);
    expect(conf).toMatch(/error_log\s+\S+\s+crit;/);
  });

  it('listens on the unprivileged port', () => {
    // The web image's master runs as uid 101 and cannot bind below 1024 (TM-21).
    expect(conf).toMatch(/listen\s+8080;/);
    expect(conf).not.toMatch(/listen\s+80;/);
  });
});

describe('the edge bounds request floods (TM-18)', () => {
  const conf = fs.readFileSync('nginx.conf', 'utf8');

  it('rate-limits and caps request bodies at the static origin', () => {
    expect(conf).toMatch(/limit_req_zone\s+\$binary_remote_addr\s+zone=static:10m\s+rate=\d+r\/s;/);
    expect(conf).toMatch(/limit_req\s+zone=static\s+burst=\d+\s+nodelay;/);
    expect(conf).toMatch(/client_max_body_size\s+1k;/);
  });

  for (const file of ['docker-compose.prod.yml', 'docker-compose.traefik.yml', 'docker-compose.traefik.prod.yml']) {
    it(`${file} applies a per-client limit to the page and the WebSocket handshake`, () => {
      const yml = fs.readFileSync(file, 'utf8');
      expect(yml).toMatch(/routers\.mexe\.middlewares=.*mexe-ratelimit/);
      expect(yml).toMatch(/middlewares\.mexe-ratelimit\.ratelimit\.average=\d+/);
      expect(yml).toMatch(/routers\.mexe-ws\.middlewares=mexe-ratelimit-ws/);
      expect(yml).toMatch(/middlewares\.mexe-ratelimit-ws\.ratelimit\.burst=\d+/);
    });
  }
});

describe('container images keep the deployment controls', () => {
  const dockerfile = fs.readFileSync('Dockerfile', 'utf8');
  const stage = (name: string): string => {
    const marker = ` AS ${name}\n`;
    const start = dockerfile.indexOf(marker);
    if (start < 0) return '';
    const bodyStart = start + marker.length;
    const next = dockerfile.indexOf('\nFROM ', bodyStart);
    return dockerfile.slice(bodyStart, next < 0 ? undefined : next);
  };

  it('builds the web image on the unprivileged nginx base (TM-21)', () => {
    expect(dockerfile).toMatch(/^FROM nginxinc\/nginx-unprivileged:/m);
  });

  it('runs the server as compiled JS with no transpiler in the image (TM-17)', () => {
    const server = stage('server');
    // One folder below package.json, as in the repo: `buildVersion()` reads `../package.json`.
    expect(server).toMatch(/^COPY package\.json \.\/$/m);
    expect(server).toContain('server.mjs ./server/server.mjs');
    expect(server).toContain('CMD ["node", "server/server.mjs"]');
    // The bundle and `ws` are the only things copied in; tsx, esbuild and npm
    // do not belong in a runtime image.
    expect(server).not.toMatch(/\btsx\b|\besbuild\b|npm ci/);
    expect(server).toMatch(/^USER node$/m);
  });
});
