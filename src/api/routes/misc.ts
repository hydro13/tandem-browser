import type { Router, Request, Response } from 'express';
import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import type { RouteContext} from '../context';
import { getActiveWC } from '../context';
import { getPasswordManager } from '../../passwords/manager';
import { UnlockAttemptLimiter } from '../../passwords/unlock-limiter';
import { tandemDir } from '../../utils/paths';
import { handleRouteError } from '../../utils/errors';
import { isSafeNavigationUrl } from '../../utils/security';
import { addInjectionOverride } from '../middleware/injection-scanner';
import { behaviorCompiler } from '../../behavior/compiler';
import { behaviorReplay } from '../../behavior/replay';
import { createRateLimitMiddleware } from '../rate-limit';
import { getActorContext, normalizeTabSource } from '../../tabs/context';
import { buildOwnershipContextForTab } from '../../tabs/runtime-context';

// Module-level live mode state (was a closure variable in server.ts)
let liveMode = false;

/** Reset module-level route state between isolated test apps. */
export function resetMiscRouteStateForTests(): void {
  liveMode = false;
}

/**
 * Register miscellaneous routes (status, config, live mode, voice, password vault, etc.).
 * @param router - Express router to attach routes to
 * @param ctx - shared manager registry and main BrowserWindow
 */
function getAppVersion(): string | undefined {
  try { return app.getVersion(); } catch { return undefined; }
}

export function registerMiscRoutes(router: Router, ctx: RouteContext): void {

  // ═══════════════════════════════════════════════
  // STATUS
  // ═══════════════════════════════════════════════

  router.get('/status', async (_req: Request, res: Response) => {
    try {
      const tab = ctx.tabManager.getActiveTab();
      // /status is a public route (health check for remote agents on the LAN
      // or tailnet). Callers without a Bearer token only learn whether Tandem
      // is up; the active tab URL, title and viewport need a token.
      const caller = res.locals.apiCaller as { kind?: string } | undefined;
      if (caller?.kind === 'public-healthcheck') {
        res.json({ ready: !!tab && !!(await getActiveWC(ctx)), version: getAppVersion() });
        return;
      }
      if (!tab) {
        res.json({ ready: false, tabs: 0 });
        return;
      }
      const wc = await getActiveWC(ctx);
      let viewport = undefined;
      if (wc) {
        try {
          const info = await wc.executeJavaScript(`
            JSON.stringify({
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              scrollTop: Math.round(document.documentElement.scrollTop),
              scrollHeight: document.documentElement.scrollHeight,
              clientHeight: document.documentElement.clientHeight,
              screenWidth: screen.width,
              screenHeight: screen.height
            })
          `);
          viewport = JSON.parse(info);
        } catch { /* viewport info is best-effort */ }
      }
      res.json({
        ready: !!wc,
        url: tab.url,
        title: tab.title,
        loading: wc ? wc.isLoading() : false,
        activeTab: tab.id,
        tabs: ctx.tabManager.count,
        version: getAppVersion(),
        cloudflare: ctx.cloudflarePolicyManager.getTabPolicy(tab.webContentsId),
        viewport,
      });
    } catch (e) {
      res.json({ ready: false, error: e instanceof Error ? e.message : String(e) });
    }
  });

  // ═══ Injection Override ═══
  // Audit #34 Medium #3: the injection scanner's 5-minute override is a
  // security-weakening action — it silences the prompt-injection blocker for
  // a domain. The *shell* already shows a double-confirmation modal before
  // calling this route (see src/api/middleware/injection-scanner.ts), so
  // shell-initiated calls pass through unchanged. Any other caller (MCP
  // tool, agent HTTP client, extension) must go through an interactive user
  // approval via taskManager.requestApproval — same pattern as the
  // guardian-mode gate in #161.
  //
  // Shell-initiated calls mark themselves with `X-Tandem-Shell-Initiated: 1`.
  // An earlier version of this gate (#164) checked the Origin header, but
  // live investigation showed that modern Electron strips Origin on
  // file:// → http://localhost cross-origin fetches, so Origin is absent
  // for the shell. The dedicated header is explicit and doesn't depend on
  // Electron version.
  //
  // No MCP tool grants agents the ability to set arbitrary HTTP headers,
  // so a prompt-injected agent cannot spoof this header through the
  // normal tool surface. Within Tandem's trust model the header is a
  // sufficient signal — the perimeter sits between web content and the
  // team, not between team members.
  router.post('/security/injection-override', async (req: Request, res: Response) => {
    try {
      const { domain } = req.body;
      if (!domain || typeof domain !== 'string') {
        res.status(400).json({ error: 'domain required' });
        return;
      }

      const shellMarker = req.headers['x-tandem-shell-initiated'];
      const isShellInitiated = shellMarker === '1' || shellMarker === 'true';

      if (!isShellInitiated) {
        const description = `Silence prompt-injection scanner for ${domain} for 5 minutes`;
        const task = ctx.taskManager.createTask(
          description,
          'claude',
          'claude',
          [{
            description,
            action: { type: 'security_weaken', params: { domain } },
            riskLevel: 'high',
            requiresApproval: true,
          }],
        );
        const approved = await ctx.taskManager.requestApproval(task, 0);
        if (!approved) {
          res.status(403).json({
            error: 'User rejected injection-override request',
            rejected: true,
            domain,
          });
          return;
        }
      }

      addInjectionOverride(domain);
      res.json({ ok: true, domain, expiresIn: '5 minutes' });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══ Folder Picker Dialog ═══
  router.post('/dialog/pick-folder', async (_req: Request, res: Response) => {
    try {
      const { dialog, BrowserWindow } = require('electron');
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
      if (!win) {
        res.status(422).json({
          error: 'Folder picker requires a local Tandem window. This endpoint is not available for remote agents.',
          localOnly: true,
        });
        return;
      }
      const result = await dialog.showOpenDialog(win, {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Choose screenshot folder',
      });
      if (result.canceled || result.filePaths.length === 0) {
        res.json({ canceled: true });
      } else {
        res.json({ path: result.filePaths[0] });
      }
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // PASSWORD MANAGER
  // ═══════════════════════════════════════════════

  router.get('/passwords/status', (_req: Request, res: Response) => {
    res.json({
      unlocked: getPasswordManager().isVaultUnlocked,
      isNewVault: getPasswordManager().isNewVault()
    });
  });

  // Brute-force protection on top of the global API rate limit: the global
  // limit (600 req/min) is far too generous for master-password guessing.
  const unlockLimiter = new UnlockAttemptLimiter();

  router.post('/passwords/unlock', async (req: Request, res: Response) => {
    const { password } = req.body;
    if (!password) {
      res.status(400).json({ error: 'Password required' });
      return;
    }

    const gate = unlockLimiter.check();
    if (!gate.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(gate.retryAfterMs / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: 'Too many failed unlock attempts. Vault unlock is temporarily locked.',
        retryAfterSeconds,
      });
      return;
    }

    const success = await getPasswordManager().unlock(password);
    if (success) {
      unlockLimiter.recordSuccess();
      res.json({ success: true, isNewVault: false });
    } else {
      unlockLimiter.recordFailure();
      res.status(401).json({ error: 'Incorrect master password' });
    }
  });

  router.post('/passwords/lock', (_req: Request, res: Response) => {
    getPasswordManager().lock();
    res.json({ success: true });
  });

  router.get('/passwords/suggest', (req: Request, res: Response) => {
    const domain = req.query.domain as string;
    if (!domain) {
      res.status(400).json({ error: 'Domain query parameter required' });
      return;
    }
    try {
      const identities = getPasswordManager().getIdentitiesForDomain(domain);
      res.json({ identities });
    } catch (err) {
      res.status(403).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/passwords/save', (req: Request, res: Response) => {
    const { domain, username, payload } = req.body;
    if (!domain || !username || !payload) {
      res.status(400).json({ error: 'domain, username, and payload required' });
      return;
    }
    try {
      getPasswordManager().saveItem(domain, username, payload);
      res.json({ success: true });
    } catch (err) {
      res.status(403).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/passwords/generate', (req: Request, res: Response) => {
    const { PasswordCrypto } = require('../../security/crypto');
    const length = req.query.length ? parseInt(req.query.length as string) : 24;
    res.json({ password: PasswordCrypto.generatePassword(length) });
  });

  // ═══════════════════════════════════════════════
  // ACTIVE TAB CONTEXT — for OpenClaw awareness
  // ═══════════════════════════════════════════════

  /**
   * GET /active-tab/context
   *
   * Returns everything OpenClaw needs to understand what the user is looking at:
   * - tab id, url, title
   * - scroll position and viewport
   * - short text extract from the page (first ~1500 chars, enough for a one-liner summary)
   * - all open tabs (id, url, title, active flag)
   *
   * Use this instead of polling /status + /page-content separately.
   */
  router.get('/active-tab/context', async (_req: Request, res: Response) => {
    try {
      const tab = ctx.tabManager.getActiveTab();
      const trackedTabIds = ctx.tabManager.listTabs().map(currentTab => currentTab.webContentsId);
      ctx.workspaceManager.reconcileTabState(trackedTabIds, tab?.webContentsId ?? null);
      const selectedWorkspace = ctx.workspaceManager.getActive();

      if (!tab) {
      res.json({
        ready: false,
        scope: { activeTab: 'tab', tabs: 'global' },
        activeWorkspace: {
          id: selectedWorkspace?.id ?? null,
          name: selectedWorkspace?.name ?? null,
          derivedFrom: ctx.workspaceManager.getActiveSource(),
        },
        activeTab: null,
        tabs: [],
      });
        return;
      }

      const wc = await getActiveWC(ctx);
      let viewport = null;
      let pageTextExcerpt = '';

      if (wc && !wc.isDestroyed()) {
        try {
          const raw = await wc.executeJavaScript(`JSON.stringify({
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            scrollTop: Math.round(document.documentElement.scrollTop),
            scrollHeight: document.documentElement.scrollHeight,
            clientHeight: document.documentElement.clientHeight
          })`);
          viewport = JSON.parse(raw);
        } catch { /* best-effort */ }

        try {
          const text = await wc.executeJavaScript(
            `document.body ? document.body.innerText.replace(/\\s+/g,' ').trim().substring(0,1500) : ''`
          );
          pageTextExcerpt = typeof text === 'string' ? text : '';
        } catch { /* best-effort */ }
      }

      const activeContext = buildOwnershipContextForTab(ctx.workspaceManager, tab);
      const allTabs = ctx.tabManager.listTabs().map(t => ({
        id: t.id,
        url: t.url,
        title: t.title,
        active: t.id === tab.id,
        workspaceId: ctx.workspaceManager.getWorkspaceIdForTab(t.webContentsId),
        workspaceName: (() => {
          const workspaceId = ctx.workspaceManager.getWorkspaceIdForTab(t.webContentsId);
          return workspaceId ? ctx.workspaceManager.get(workspaceId)?.name ?? null : null;
        })(),
        source: normalizeTabSource(t.source),
        actor: getActorContext(t.source),
      }));

      res.json({
        ready: !!wc,
        scope: { activeTab: 'tab', tabs: 'global' },
        activeWorkspace: {
          id: selectedWorkspace?.id ?? null,
          name: selectedWorkspace?.name ?? null,
          derivedFrom: ctx.workspaceManager.getActiveSource(),
          matchesFocusedTab: selectedWorkspace?.id
            ? selectedWorkspace.id === activeContext.workspace.id
            : activeContext.workspace.matchesSelection,
        },
        activeTab: {
          id: tab.id,
          url: tab.url,
          title: tab.title,
          loading: wc ? wc.isLoading() : false,
          viewport,
          pageTextExcerpt,
          workspaceId: activeContext.workspace.id,
          workspaceName: activeContext.workspace.name,
          source: activeContext.source,
          actor: activeContext.actor,
          context: activeContext,
        },
        tabs: allTabs,
      });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // EVENT STREAM — SSE (Phase 2)
  // ═══════════════════════════════════════════════

  router.get('/events/stream', (req: Request, res: Response) => {
    ctx.eventStream.sseHandler(req, res);
  });

  router.get('/events/recent', (req: Request, res: Response) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const events = ctx.eventStream.getRecent(limit);
      res.json({ events });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // LIVE MODE — Wingman live monitoring toggle
  // ═══════════════════════════════════════════════

  router.get('/live/status', (_req: Request, res: Response) => {
    res.json({ enabled: liveMode });
  });

  router.post('/live/toggle', (req: Request, res: Response) => {
    const { enabled } = req.body;
    liveMode = (enabled !== undefined) ? !!enabled : !liveMode;
    // Notify panel UI about live mode change
    ctx.panelManager.sendLiveModeChanged(liveMode);
    res.json({ ok: true, enabled: liveMode });
  });

  // Filtered SSE stream — only active when live mode is on
  router.get('/live/stream', (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    res.write(`data: ${JSON.stringify({ type: 'live-status', enabled: liveMode })}\n\n`);

    const unsubscribe = ctx.eventStream.subscribe((event) => {
      if (!liveMode) return; // Skip events when live mode is off
      // Filter: only send meaningful events (skip scroll noise)
      if (event.type === 'scroll') return;
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        unsubscribe();
      }
    });

    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch { clearInterval(heartbeat); unsubscribe(); }
    }, 30000);

    req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
  });

  // ═══════════════════════════════════════════════
  // ACTIVITY LOG
  // ═══════════════════════════════════════════════

  router.get('/activity-log', (req: Request, res: Response) => {
    try {
      const limit = parseInt(req.query.limit as string) || 100;
      const since = req.query.since ? parseInt(req.query.since as string) : undefined;
      const types = req.query.types ? (req.query.types as string).split(',') : undefined;

      let entries = ctx.activityTracker.getLog(limit * 2, since); // fetch extra to compensate for filtering

      if (types) {
        entries = entries.filter(e => types.includes(e.type));
      }

      entries = entries.slice(-limit);

      res.json({ entries, count: entries.length });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // BEHAVIORAL LEARNING — Stats endpoint
  // ═══════════════════════════════════════════════

  router.get('/behavior/stats', (_req: Request, res: Response) => {
    try {
      const stats = ctx.behaviorObserver.getStats();
      res.json(stats);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/behavior/clear', createRateLimitMiddleware({
    bucket: 'misc-behavior-clear',
    windowMs: 60_000,
    max: 5,
    message: 'Too many behavior clear requests. Retry shortly.',
  }), (_req: Request, res: Response) => {
    try {
      const rawDir = tandemDir('behavior', 'raw');
      if (fs.existsSync(rawDir)) {
        const files = fs.readdirSync(rawDir).filter(f => f.endsWith('.jsonl'));
        for (const file of files) {
          fs.unlinkSync(path.join(rawDir, file));
        }
      }
      res.json({ ok: true, cleared: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // Force a fresh compile of the behavioural profile from the current
  // raw JSONL stream and hand the agent the new numbers immediately.
  // Useful after a long typing session when the user wants the agent
  // to incorporate the new rhythm without restarting Tandem.
  router.post('/behavior/recompile', createRateLimitMiddleware({
    bucket: 'misc-behavior-recompile',
    windowMs: 60_000,
    max: 10,
    message: 'Too many behavior recompile requests. Retry shortly.',
  }), (_req: Request, res: Response) => {
    try {
      const profile = behaviorCompiler.compile();
      behaviorReplay.refreshProfile();
      res.json({ ok: true, profile });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // SITE MEMORY — Phase 3.1
  // ═══════════════════════════════════════════════

  router.get('/memory/sites', (_req: Request, res: Response) => {
    try {
      const sites = ctx.siteMemory.listSites();
      res.json({ sites });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/memory/site/:domain', (req: Request, res: Response) => {
    try {
      const data = ctx.siteMemory.getSite(req.params.domain as string);
      if (!data) { res.status(404).json({ error: 'Site not found' }); return; }
      res.json(data);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/memory/site/:domain/diff', (req: Request, res: Response) => {
    try {
      const diffs = ctx.siteMemory.getDiffs(req.params.domain as string);
      res.json({ diffs });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/memory/search', (req: Request, res: Response) => {
    try {
      const q = req.query.q as string;
      if (!q) { res.status(400).json({ error: 'q parameter required' }); return; }
      const results = ctx.siteMemory.search(q);
      res.json({ results });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // WATCH — Phase 3.2
  // ═══════════════════════════════════════════════

  router.post('/watch/add', (req: Request, res: Response) => {
    try {
      const { url, intervalMinutes = 30, diffMode } = req.body;
      if (!url) { res.status(400).json({ error: 'url required' }); return; }
      const result = ctx.watchManager.addWatch(url, intervalMinutes, diffMode);
      if ('error' in result) { res.status(400).json(result); return; }
      res.json({ ok: true, watch: result });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/watch/list', (_req: Request, res: Response) => {
    try {
      const watches = ctx.watchManager.listWatches();
      res.json({ watches });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.delete('/watch/remove', (req: Request, res: Response) => {
    try {
      const { url, id } = req.body;
      const removed = ctx.watchManager.removeWatch(id || url);
      res.json({ ok: removed });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/watch/check', async (req: Request, res: Response) => {
    try {
      const { url, id } = req.body;
      const results = await ctx.watchManager.forceCheck(id || url);
      res.json(results);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // HEADLESS — Phase 3.3
  // ═══════════════════════════════════════════════

  router.post('/headless/open', async (req: Request, res: Response) => {
    try {
      const { url } = req.body;
      if (!url) { res.status(400).json({ error: 'url required' }); return; }
      if (!isSafeNavigationUrl(url)) {
        res.status(400).json({ error: 'Unsafe URL scheme or private/loopback host', url });
        return;
      }
      const result = await ctx.headlessManager.open(url);
      res.json(result);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/headless/content', async (_req: Request, res: Response) => {
    try {
      const result = await ctx.headlessManager.getContent();
      res.json(result);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/headless/status', (_req: Request, res: Response) => {
    try {
      res.json(ctx.headlessManager.getStatus());
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/headless/show', (_req: Request, res: Response) => {
    try {
      const shown = ctx.headlessManager.show();
      res.json({ ok: shown });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/headless/hide', (_req: Request, res: Response) => {
    try {
      const hidden = ctx.headlessManager.hide();
      res.json({ ok: hidden });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/headless/close', (_req: Request, res: Response) => {
    try {
      ctx.headlessManager.close();
      res.json({ ok: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // FORM MEMORY — Phase 3.4
  // ═══════════════════════════════════════════════

  router.get('/forms/memory', (_req: Request, res: Response) => {
    try {
      const domains = ctx.formMemory.listAll();
      res.json({ domains });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/forms/memory/:domain', (req: Request, res: Response) => {
    try {
      const data = ctx.formMemory.getForDomain(req.params.domain as string);
      if (!data) { res.status(404).json({ error: 'No form data for this domain' }); return; }
      res.json(data);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/forms/fill', (req: Request, res: Response) => {
    try {
      const { domain } = req.body;
      if (!domain) { res.status(400).json({ error: 'domain required' }); return; }
      const fields = ctx.formMemory.getFillData(domain);
      if (!fields) { res.status(404).json({ error: 'No form data for this domain' }); return; }
      res.json({ domain, fields });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.delete('/forms/memory/:domain', (req: Request, res: Response) => {
    try {
      const deleted = ctx.formMemory.deleteDomain(req.params.domain as string);
      res.json({ ok: deleted });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // PIP — Picture-in-Picture
  // ═══════════════════════════════════════════════

  router.post('/pip/toggle', (req: Request, res: Response) => {
    try {
      const { open } = req.body;
      const visible = ctx.pipManager.toggle(open);
      res.json({ ok: true, visible });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/pip/status', (_req: Request, res: Response) => {
    try {
      res.json(ctx.pipManager.getStatus());
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // CLARONOTE — Notes & Recording
  // ═══════════════════════════════════════════════

  router.post('/claronote/login', createRateLimitMiddleware({
    bucket: 'misc-claronote-login',
    windowMs: 60_000,
    max: 10,
    message: 'Too many ClaroNote login requests. Retry shortly.',
  }), async (req: Request, res: Response) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        res.status(400).json({ error: 'Email and password required' });
        return;
      }

      const result = await ctx.claroNoteManager.login(email, password);
      if (result.success) {
        res.json({ success: true, user: ctx.claroNoteManager.getAuth()?.user });
      } else {
        res.status(401).json({ success: false, error: result.error });
      }
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/claronote/logout', async (_req: Request, res: Response) => {
    try {
      await ctx.claroNoteManager.logout();
      res.json({ success: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/claronote/me', async (_req: Request, res: Response) => {
    try {
      const user = await ctx.claroNoteManager.getMe();
      res.json({ user });
    } catch (e) {
      res.status(401).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  router.get('/claronote/status', (_req: Request, res: Response) => {
    try {
      const auth = ctx.claroNoteManager.getAuth();
      res.json({
        authenticated: !!auth,
        user: auth?.user || null,
        recording: ctx.claroNoteManager.getRecordingStatus()
      });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // Recording
  router.post('/claronote/record/start', async (_req: Request, res: Response) => {
    try {
      const result = await ctx.claroNoteManager.startRecording();
      if (result.success) {
        res.json({ success: true });
      } else {
        res.status(400).json({ success: false, error: result.error });
      }
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/claronote/record/stop', async (_req: Request, res: Response) => {
    try {
      const result = await ctx.claroNoteManager.stopRecording();
      if (result.success) {
        res.json({ success: true, noteId: result.noteId });
      } else {
        res.status(400).json({ success: false, error: result.error });
      }
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // Notes
  router.get('/claronote/notes', async (req: Request, res: Response) => {
    try {
      const limitParam = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
      const limit = parseInt(limitParam as string || '10') || 10;
      const notes = await ctx.claroNoteManager.getNotes(limit);
      res.json({ notes });
    } catch (e) {
      res.status(401).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  router.get('/claronote/notes/:id', async (req: Request, res: Response) => {
    try {
      const noteId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const note = await ctx.claroNoteManager.getNote(noteId);
      res.json({ note });
    } catch (e) {
      res.status(404).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // Upload audio recording from renderer
  router.post('/claronote/upload', async (req: Request, res: Response) => {
    try {
      const { audioBase64, duration } = req.body;
      if (!audioBase64) { res.status(400).json({ error: 'audioBase64 required' }); return; }
      const audioBuffer = Buffer.from(audioBase64, 'base64');
      const noteId = await ctx.claroNoteManager.uploadRecording(audioBuffer, duration || 0);
      res.json({ ok: true, noteId });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // DATA — Wipe
  // ═══════════════════════════════════════════════

  router.post('/data/wipe', createRateLimitMiddleware({
    bucket: 'misc-data-wipe',
    windowMs: 60_000,
    max: 3,
    message: 'Too many data wipe requests. Retry shortly.',
  }), (_req: Request, res: Response) => {
    try {
      const baseDir = tandemDir();

      // Wipe chat history
      const chatPath = path.join(baseDir, 'chat-history.json');
      if (fs.existsSync(chatPath)) fs.unlinkSync(chatPath);

      // Wipe config
      const configPath = path.join(baseDir, 'config.json');
      if (fs.existsSync(configPath)) fs.unlinkSync(configPath);

      // Wipe behavior data
      const rawDir = path.join(baseDir, 'behavior', 'raw');
      if (fs.existsSync(rawDir)) {
        const files = fs.readdirSync(rawDir).filter(f => f.endsWith('.jsonl'));
        for (const file of files) {
          fs.unlinkSync(path.join(rawDir, file));
        }
      }

      res.json({ ok: true, wiped: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // WORKFLOW ENGINE (Phase 5)
  // ═══════════════════════════════════════════════

  router.get('/workflows', async (_req: Request, res: Response) => {
    try {
      const workflows = await ctx.workflowEngine.getWorkflows();
      res.json({ workflows });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/workflows', async (req: Request, res: Response) => {
    try {
      const { name, description, steps, variables } = req.body;
      if (!name || !steps) {
        res.status(400).json({ error: 'name and steps required' });
        return;
      }

      const id = await ctx.workflowEngine.saveWorkflow({
        name,
        description,
        steps,
        variables
      });

      res.json({ id });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.delete('/workflows/:id', async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      await ctx.workflowEngine.deleteWorkflow(id);
      res.json({ ok: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/workflow/run', async (req: Request, res: Response) => {
    try {
      const { workflowId, variables } = req.body;
      if (!workflowId) {
        res.status(400).json({ error: 'workflowId required' });
        return;
      }

      const wc = await getActiveWC(ctx);
      if (!wc) {
        res.status(500).json({ error: 'No active tab' });
        return;
      }

      const executionId = await ctx.workflowEngine.runWorkflow(
        workflowId,
        ctx.win,
        variables || {}
      );

      res.json({ executionId });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/workflow/status/:executionId', async (req: Request, res: Response) => {
    try {
      const executionId = req.params.executionId as string;
      if (Array.isArray(executionId)) {
        res.status(400).json({ error: 'Invalid executionId' });
        return;
      }
      const status = await ctx.workflowEngine.getExecutionStatus(executionId);

      if (!status) {
        res.status(404).json({ error: 'Execution not found' });
        return;
      }

      res.json(status);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/workflow/stop', async (req: Request, res: Response) => {
    try {
      const { executionId } = req.body;
      if (!executionId) {
        res.status(400).json({ error: 'executionId required' });
        return;
      }

      await ctx.workflowEngine.stopWorkflow(executionId);
      res.json({ ok: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/workflow/running', async (_req: Request, res: Response) => {
    try {
      const executions = await ctx.workflowEngine.getRunningExecutions();
      res.json({ executions });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  // ═══════════════════════════════════════════════
  // LOGIN STATE MANAGER (Phase 5)
  // ═══════════════════════════════════════════════

  router.get('/auth/states', async (_req: Request, res: Response) => {
    try {
      const states = await ctx.loginManager.getAllStates();
      res.json({ states });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/auth/state/:domain', async (req: Request, res: Response) => {
    try {
      const domain = req.params.domain as string;
      const state = await ctx.loginManager.getLoginState(domain);
      res.json(state);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/auth/check', async (_req: Request, res: Response) => {
    try {
      const wc = await getActiveWC(ctx);
      if (!wc) {
        res.status(500).json({ error: 'No active tab' });
        return;
      }

      const state = await ctx.loginManager.checkCurrentPage(ctx.win);
      res.json(state);
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.get('/auth/is-login-page', createRateLimitMiddleware({
    bucket: 'misc-auth-is-login-page',
    windowMs: 60_000,
    max: 30,
    message: 'Too many login-page checks. Retry shortly.',
  }), async (_req: Request, res: Response) => {
    try {
      const wc = await getActiveWC(ctx);
      if (!wc) {
        res.status(500).json({ error: 'No active tab' });
        return;
      }

      const isLoginPage = await ctx.loginManager.isLoginPage(ctx.win);
      res.json({ isLoginPage });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.post('/auth/update', createRateLimitMiddleware({
    bucket: 'misc-auth-update',
    windowMs: 60_000,
    max: 20,
    message: 'Too many auth state updates. Retry shortly.',
  }), async (req: Request, res: Response) => {
    try {
      const { domain, status, username } = req.body;
      if (!domain || !status) {
        res.status(400).json({ error: 'domain and status required' });
        return;
      }

      await ctx.loginManager.updateLoginState(domain, status, username);
      res.json({ ok: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });

  router.delete('/auth/state/:domain', createRateLimitMiddleware({
    bucket: 'misc-auth-delete',
    windowMs: 60_000,
    max: 10,
    message: 'Too many auth state deletions. Retry shortly.',
  }), async (req: Request, res: Response) => {
    try {
      const domain = req.params.domain as string;
      await ctx.loginManager.clearLoginState(domain);
      res.json({ ok: true });
    } catch (e) {
      handleRouteError(res, e);
    }
  });
}
