// The page is read only when the person taps the button. The result goes to
// this extension's own tab and stays in memory until the browser closes.
browser.action.onClicked.addListener(async (tab) => {
  const id = crypto.randomUUID();
  let page;
  try {
    const [injection] = await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ["extract.js"] });
    if (injection?.error) throw injection.error;
    if (!injection?.result) throw new Error("empty result");
    page = injection.result;
  } catch (error) {
    page = { error: String(error?.message || error), title: tab.title || "", url: tab.url || "" };
  }
  try {
    await browser.storage.session.set({ [id]: page });
  } catch (error) {
    await browser.storage.session.set({ [id]: { error: String(error?.message || error), title: page.title, url: page.url } });
  }
  await browser.tabs.create({ url: `reader.html#${id}`, index: tab.index + 1, ...(tab.id >= 0 && { openerTabId: tab.id }) })
    .catch(() => browser.tabs.create({ url: `reader.html#${id}` }));
});
