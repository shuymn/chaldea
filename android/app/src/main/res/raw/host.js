(() => {
  if (window !== window.top || window.host) return;
  const pending = new Map();
  let requests = 0;
  const post = (type, fields) =>
    window.chaldeaPort.postMessage(JSON.stringify({ key: __KEY__, type, ...fields }));
  const ask = (type, fields) =>
    new Promise((resolve, reject) => {
      const id = ++requests;
      pending.set(id, { resolve, reject });
      post(type, { id, ...fields });
    });
  window.host = {
    androidShell: true,
    pairedHost: __HOST_NAME__,
    copyText: (text, html) => ask("copyText", { text, html }).then(() => {}),
    readClipboardText: () => ask("readClipboardText"),
    disconnect: () => post("disconnect"),
    daemonConnected: () => post("daemonConnected"),
    daemonDisconnected: () => post("daemonDisconnected"),
    setCanGoBack: (canGoBack) => post("setCanGoBack", { canGoBack }),
    receive: {
      settle: (id, succeeded, value) => {
        const request = pending.get(id);
        pending.delete(id);
        if (succeeded) request?.resolve(value);
        else request?.reject(new Error("The clipboard is not available"));
      },
    },
  };
})();
