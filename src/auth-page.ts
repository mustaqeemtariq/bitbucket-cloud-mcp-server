import { createHash } from "node:crypto";
import type { Response } from "express";

const styles = `
  * { box-sizing: border-box }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 32px 16px;
    font: 15px/1.5 system-ui, sans-serif; color: #182841;
    background: radial-gradient(ellipse at top, #dfecff, transparent 66%),
      radial-gradient(#dce4f0 0.8px, transparent 1px) 0 0 / 20px 20px, #f5f8fc;
  }
  main { width: min(100%, 500px); min-width: 0; overflow-wrap: anywhere }
  article {
    padding: clamp(22px, 6vw, 36px); background: white; border: 1px solid #dfe6f0;
    border-radius: 20px; box-shadow: 0 18px 50px #1432610d, 0 3px 8px #14326106;
  }
  header, li, button, footer { display: flex; align-items: center; gap: 12px }
  header { font-weight: 700; letter-spacing: -.02em; font-size: 17px }
  h1 { font-size: clamp(24px, 5vw, 30px); line-height: 1.2; letter-spacing: -.035em; margin: 26px 0 10px }
  p { color: #495c75; margin: 0 0 20px }
  strong, label { color: #182841; font-weight: 600 }
  ul { padding: 0; margin: 24px 0; list-style: none }
  li { align-items: flex-start; margin: 16px 0 }
  li svg { width: 38px; height: 38px; flex: none; background: #edf4ff; color: #175bce; padding: 9px; border-radius: 10px }
  small, code { display: block; font-size: 14px; color: #52647c }
  aside { border-block: 1px solid #e4eaf2; padding: 15px 0; font-size: 13px }
  code { font: 13px/1.6 ui-monospace, monospace; margin-top: 4px; direction: ltr; unicode-bidi: isolate }
  details { margin-top: 8px }
  summary { color: #475a75; cursor: pointer; width: fit-content }
  form { margin: 0 }
  .actions { display: flex; gap: 10px; margin-top: 24px }
  button, select { font: inherit; border: 1px solid #ccd6e3; padding: 11px 16px; border-radius: 9px; cursor: pointer }
  select { display: block; width: 100%; margin-top: 6px; background: white; color: inherit }
  button { justify-content: center; background: white; color: #344561; font-weight: 600 }
  button:hover { background: #f2f5fa }
  button.primary { flex: 1; background: #155bd7; color: white; border-color: transparent }
  button.primary:hover { background: #1049b4 }
  :focus-visible { outline: 3px solid #3182e9; outline-offset: 3px }
  footer { justify-content: center; margin-top: 20px; font-size: 13px; color: #495c75 }
  a { color: #1755b5; text-underline-offset: 3px }
  @media (max-width: 430px) { .actions { flex-direction: column; gap: 8px } }
`;
const styleHash = createHash("sha256").update(styles).digest("base64");

export function authPage(res: Response, title: string, content: string) {
  // A same-origin form POST needs its Origin header. Keep scripts and framing disabled.
  res.set("Referrer-Policy", "same-origin");
  res.set("Content-Security-Policy", `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  res.type("html").send(`<!doctype html>
<html lang="en"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Bitbucket MCP</title><style>${styles}</style>
</head><body><main>
  <article>
    <header>
      <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40">
        <defs>
          <linearGradient id="sky" x2="0.8" y2="1">
            <stop stop-color="#42c4ed"/><stop offset="1" stop-color="#2064db"/>
          </linearGradient>
        </defs>
        <rect width="40" height="40" rx="11" fill="url(#sky)"/>
        <path d="M12 14 6 20l6 6m16-12 6 6-6 6" fill="none" stroke="white" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M17 28c0-10 6-6 6-16" fill="none" stroke="white" stroke-width="2.6"/>
        <circle cx="17" cy="28" r="2.6" fill="white"/>
        <circle cx="23" cy="12" r="2.6" fill="white"/>
      </svg>Bitbucket MCP
    </header>
    <h1>${title}</h1>
    ${content}
  </article>
  <footer>Independent integration <span aria-hidden="true">·</span> <a href="/privacy" target="_blank" rel="noopener noreferrer">Privacy policy</a></footer>
</main></body></html>`);
}

export function actions(state: string, label: string) {
  return `<input type="hidden" name="state" value="${state}">
    <div class="actions">
      <button class="primary" type="submit">${label}
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16m-7-7 7 7-7 7"/></svg>
      </button>
      <button type="submit" formaction="/oauth/cancel" formnovalidate>Cancel</button>
    </div>`;
}
