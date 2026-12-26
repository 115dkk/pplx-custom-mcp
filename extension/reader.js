import { KIND_LABEL, renderText, splitText } from "./format.js";
import { buildSheets } from "./media.js";

const PART_LENGTH = 20_000;
const $ = (id) => document.getElementById(id);
const number = (value) => value.toLocaleString("ko-KR");

let page;
let view;
let text = "";
let collecting = null;
let sheetUrls = [];
let statusTimer;

function say(message) {
  $("status").textContent = message;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { $("status").textContent = ""; }, 4000);
}

async function copyText(value, message) {
  try {
    await navigator.clipboard.writeText(value);
    say(message);
  } catch {
    $("text").focus();
    $("text").select();
    say("복사하지 못했습니다. 선택된 글을 직접 복사하십시오.");
  }
}

function saveBlob(blob, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

const fileName = (suffix) => `${(page.title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "page").slice(0, 60)}${suffix}`;

function showText() {
  text = renderText(page, view, { links: $("links").checked });
  $("text").value = text;
  $("count").textContent = `${number(text.length)}자`;
  const parts = splitText(text, PART_LENGTH);
  $("split").hidden = parts.length < 2;
  $("parts").replaceChildren(...parts.map((part, i) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${i + 1}/${parts.length}`;
    button.setAttribute("aria-label", `${parts.length}개 중 ${i + 1}번째 복사`);
    button.onclick = () => copyText(part, `${i + 1}번째 부분을 복사했습니다.`);
    return button;
  }));
}

function clearSheets() {
  sheetUrls.forEach((url) => URL.revokeObjectURL(url));
  sheetUrls = [];
  $("sheets").replaceChildren();
  $("failed").hidden = true;
}

function showView(name) {
  collecting?.abort();
  view = page.views[name];
  clearSheets();
  showText();
  const counts = Object.entries(KIND_LABEL).filter(([kind]) => view.counts[kind]).map(([kind, label]) => `${label} ${number(view.counts[kind])}개`);
  $("media").hidden = !counts.length;
  $("media-title").textContent = counts.join(", ");
}

function addSheet({ blob, index }) {
  const url = URL.createObjectURL(blob);
  sheetUrls.push(url);
  const figure = document.createElement("figure");
  const image = document.createElement("img");
  image.src = url;
  image.alt = `이미지 모음 ${index + 1}`;
  const actions = document.createElement("div");
  actions.className = "actions";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "primary";
  copy.textContent = `모음 ${index + 1} 복사`;
  copy.onclick = async () => {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      say("이미지를 복사했습니다. AI 채팅에 붙여 넣으십시오.");
    } catch {
      say("이미지를 복사하지 못했습니다. 저장한 뒤 첨부하십시오.");
    }
  };
  const save = document.createElement("button");
  save.type = "button";
  save.textContent = "저장";
  save.setAttribute("aria-label", `모음 ${index + 1} 저장`);
  save.onclick = () => saveBlob(blob, fileName(` 이미지 ${index + 1}.png`));
  actions.append(copy, save);
  figure.append(image, actions);
  $("sheets").append(figure);
}

function showFailures(failed) {
  // A one-pixel tracker is not something the person was looking at.
  const items = failed.filter((item) => item.reason !== "tracking pixel");
  $("failed").hidden = !items.length;
  $("failed").querySelector("summary").textContent = `받지 못한 이미지 ${number(items.length)}개`;
  $("failed").querySelector("ul").replaceChildren(...items.map((item) => {
    const row = document.createElement("li");
    row.textContent = `${KIND_LABEL[item.kind]} ${item.id}: ${item.reason}`;
    return row;
  }));
}

// Image hosts often answer only when the request names the page that shows the
// picture. The browser sent that page's origin before, so send the same one.
async function setReferer() {
  const tab = await browser.tabs.getCurrent();
  await browser.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [tab.id],
    addRules: [{
      id: tab.id,
      condition: { tabIds: [tab.id], resourceTypes: ["xmlhttprequest"] },
      action: { type: "modifyHeaders", requestHeaders: [{ header: "Referer", operation: "set", value: `${new URL(page.url).origin}/` }] },
    }],
  });
}

async function collect() {
  // Must be the first call: the request is only allowed directly after a tap.
  const granted = await browser.permissions.request({ origins: ["<all_urls>"] }).catch(() => false);
  if (!granted) {
    say("권한이 없어 이미지를 받지 못했습니다. 글은 복사할 수 있습니다.");
    return;
  }
  const controller = new AbortController();
  collecting = controller;
  clearSheets();
  $("media-permission").hidden = true;
  $("collect").disabled = true;
  $("cancel").hidden = false;
  $("progress").hidden = false;
  $("progress").removeAttribute("value");
  try {
    await setReferer();
    const { failed } = await buildSheets(view.media, {
      signal: controller.signal,
      onProgress: ({ done, total }) => {
        $("progress").max = total;
        $("progress").value = done;
      },
      onSheet: (sheet) => { if (!controller.signal.aborted) addSheet(sheet); },
    });
    if (controller.signal.aborted) return;
    showFailures(failed);
    say(sheetUrls.length ? `${sheetUrls.length}장으로 모았습니다.` : "모을 수 있는 이미지가 없습니다.");
  } catch (error) {
    if (!controller.signal.aborted) say(`이미지를 모으지 못했습니다. ${error?.message || error}`);
  } finally {
    // A newer run may already own the controls.
    if (collecting === controller) {
      collecting = null;
      $("collect").disabled = false;
      $("cancel").hidden = true;
      $("progress").hidden = true;
    }
  }
}

function showError() {
  $("error").hidden = false;
  $("error-help").textContent = /^https?:/.test(page?.url || "")
    ? "파이어폭스가 이 사이트에서는 확장의 접근을 막거나, 페이지가 아직 열리는 중입니다. 다시 열어 보거나 화면을 캡처해 주십시오."
    : "파이어폭스 설정 화면이나 PDF 같은 특수한 화면에서는 쓸 수 없습니다. 읽을 페이지를 연 뒤 다시 누르십시오.";
  $("error-detail").textContent = page?.error || "";
}

async function start() {
  const id = location.hash.slice(1);
  page = (await browser.storage.session.get(id))[id];
  if (!page || page.error) return showError();
  document.title = `${page.title} - 글 넘기기`;
  $("title").textContent = page.title;
  $("source").textContent = page.url;
  $("source").href = page.url;
  $("tab-selection").hidden = !page.views.selection;
  const first = page.views.selection ? "selection" : "main";
  for (const radio of document.querySelectorAll("[name=view]")) {
    radio.checked = radio.value === first;
    radio.onchange = () => showView(radio.value);
  }
  $("links").onchange = showText;
  $("copy").onclick = () => copyText(text, "복사했습니다. AI 채팅에 붙여 넣으십시오.");
  $("save").onclick = () => saveBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), fileName(".txt"));
  $("collect").onclick = collect;
  $("cancel").onclick = () => collecting?.abort();
  $("media-permission").hidden = await browser.permissions.contains({ origins: ["<all_urls>"] });
  showView(first);
  $("app").hidden = false;
}

start();
