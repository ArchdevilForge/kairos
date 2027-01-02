const ERR_ABORTED = -3;
const DEFAULT_MAX_RELOADS = 2;

export function attachWindowRecoveryHandlers({
  win,
  loadContent,
  showRecoveryDialog,
  onQuit,
  isQuitting,
  maxAutoReloads = DEFAULT_MAX_RELOADS,
  logger = console,
}) {
  let reloadAttempts = 0;
  let dialogOpen = false;

  const revealWindow = () => {
    if (!win || win.isDestroyed?.()) return;
    if (typeof win.isVisible === 'function' && !win.isVisible()) {
      win.show();
    }
  };

  const promptRecovery = async (title, message, detail) => {
    if (dialogOpen || isQuitting?.()) return;
    dialogOpen = true;
    revealWindow();
    try {
      const action = await showRecoveryDialog({ title, message, detail });
      if (action === 'retry') {
        reloadAttempts = 0;
        if (!win.isDestroyed?.()) {
          loadContent();
        }
      } else if (action === 'quit') {
        onQuit?.();
      }
    } finally {
      dialogOpen = false;
    }
  };

  const handleDidFinishLoad = () => {
    reloadAttempts = 0;
  };

  const handleDidFailLoad = (
    _event,
    errorCode,
    errorDescription,
    validatedURL,
    isMainFrame = true,
  ) => {
    if (isQuitting?.()) return;
    // Ignore ERR_ABORTED (-3) and non-main-frame failures.
    if (errorCode === ERR_ABORTED || isMainFrame === false) {
      return;
    }

    logger.error?.(
      `[kairos-desk] renderer did-fail-load (code=${errorCode}, desc=${errorDescription}, url=${validatedURL})`,
    );

    if (reloadAttempts < maxAutoReloads) {
      reloadAttempts += 1;
      revealWindow();
      if (!win.isDestroyed?.()) {
        loadContent();
      }
      return;
    }

    void promptRecovery(
      'Kairos Window Failed to Load',
      'The Kairos interface failed to load after multiple attempts.',
      `${errorDescription || 'Load error'} (code ${errorCode})${validatedURL ? `\nURL: ${validatedURL}` : ''}`,
    );
  };

  const handleRenderProcessGone = (_event, details = {}) => {
    if (isQuitting?.()) return;
    if (details.reason === 'clean-exit') {
      return;
    }

    logger.error?.(
      `[kairos-desk] render-process-gone (reason=${details.reason}, exitCode=${details.exitCode})`,
    );

    if (reloadAttempts < maxAutoReloads) {
      reloadAttempts += 1;
      revealWindow();
      if (!win.isDestroyed?.()) {
        loadContent();
      }
      return;
    }

    void promptRecovery(
      'Kairos Renderer Crashed',
      'The Kairos interface stopped unexpectedly and could not recover automatically.',
      `Reason: ${details.reason || 'unknown'} (exit code ${details.exitCode ?? 'unknown'})`,
    );
  };

  win.webContents.on('did-finish-load', handleDidFinishLoad);
  win.webContents.on('did-fail-load', handleDidFailLoad);
  win.webContents.on('render-process-gone', handleRenderProcessGone);

  return {
    getReloadAttempts: () => reloadAttempts,
    dispose: () => {
      win.webContents.removeListener?.('did-finish-load', handleDidFinishLoad);
      win.webContents.removeListener?.('did-fail-load', handleDidFailLoad);
      win.webContents.removeListener?.('render-process-gone', handleRenderProcessGone);
    },
  };
}
