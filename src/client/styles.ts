/**
 * 设置卡片外壳。
 *
 * 共享的 `.dsm-plugin-card*` 来自插件家族（dsh-connect-workbuddy / dsh-connect-qoder，MIT）：
 * 同一套外壳尺寸、圆角和主题变量。模型区沿用 WorkBuddy 的紧凑双行列表。
 *
 * @module dsh-cursor-connect/client/styles
 */

export const CURSOR_CARD_CSS = `
.dsm-cursor-approval-stop{display:flex;align-items:center;gap:6px;white-space:nowrap}
.dsm-cursor-approval-stop button{font:inherit;font-size:12px;min-block-size:28px;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2,#636569);border-radius:6px;background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,inherit);cursor:pointer}
.dsm-cursor-approval-stop button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-3,transparent)}
.dsm-cursor-approval-stop button:disabled{opacity:.55;cursor:default}
.dsm-cursor-approval-stop [role=status]{font-size:12px;color:var(--dsw-alias-state-error-primary,#b32532)}
.dsm-plugin-card.dsm-cursor-card{container-type:inline-size;border:1px solid var(--dsw-alias-border-l2,#36373b);background:var(--dsw-alias-bg-layer-2,#25262b);border-radius:10px;list-style:none;overflow:clip}
.dsm-plugin-card-open.dsm-cursor-card{background:var(--dsw-alias-bg-layer-2,#25262b);border-color:var(--dsw-alias-border-l2,#36373b)}
.dsm-cursor-card .dsm-plugin-card-header{appearance:none;width:100%;font:inherit;color:inherit;text-align:left;background:transparent;border:0;align-items:center;gap:12px;padding:10px 12px;display:flex}
.dsm-cursor-card .dsm-plugin-card-head{flex-direction:column;flex:1;gap:2px;min-width:0;display:flex}
.dsm-cursor-card .dsm-plugin-card-title{color:var(--dsw-alias-label-primary,#e6e6e6);font-size:13px;font-weight:600;line-height:20px}
.dsm-cursor-card .dsm-plugin-card-description{color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-body{display:flex;flex-direction:column;gap:10px;padding:0 12px 12px;min-inline-size:0}
.dsm-cursor-connection-heading{display:none}
.dsm-cursor-field{display:flex;flex-direction:column;align-items:stretch;gap:4px;min-inline-size:0}
.dsm-cursor-field label{color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;font-weight:400;line-height:16px;overflow-wrap:anywhere}
.dsm-cursor-field input,.dsm-cursor-field select{font:inherit;font-size:12px;min-block-size:30px;inline-size:100%;box-sizing:border-box;padding:4px 8px;border:1px solid var(--dsw-alias-border-l4,#555);border-radius:6px;background:var(--dsw-alias-bg-layer-3,#202126);color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-cursor-field select{cursor:pointer;text-overflow:ellipsis}
.dsm-cursor-field input:hover:not(:disabled),.dsm-cursor-field select:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dsm-cursor-field input:focus-visible,.dsm-cursor-field select:focus-visible,.dsm-cursor-actions button:focus-visible,.dsm-cursor-model-check input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-cursor-key-input-shell>input:focus-visible{outline:0}
.dsm-cursor-field input:disabled,.dsm-cursor-field select:disabled{cursor:not-allowed;opacity:.5}
.dsm-cursor-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.dsm-cursor-actions button,.dsm-cursor-auth a{font:inherit;font-size:11px;min-block-size:28px;padding:4px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#36373b);background:var(--dsw-alias-bg-layer-3,#202126);color:var(--dsw-alias-label-primary,#e6e6e6);cursor:pointer}
.dsm-cursor-authentication{display:grid;gap:10px;min-inline-size:0}
.dsm-cursor-auth{display:grid;gap:10px;min-inline-size:0;overflow-wrap:anywhere}
.dsm-cursor-auth-options{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.dsm-cursor-auth-option{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:7px;background:var(--dsw-alias-bg-layer-2,#25262b);cursor:pointer;transition:border-color 150ms ease,background-color 150ms ease}
.dsm-cursor-auth-option:hover{border-color:var(--dsw-alias-label-dimmed,#777)}
.dsm-cursor-auth-option.is-selected{border-color:var(--dsw-alias-brand-primary,#5686fe);background:var(--dsw-alias-bg-layer-3,#202126)}
.dsm-cursor-auth-option:has(input:disabled){cursor:not-allowed;opacity:.55}
.dsm-cursor-auth-option input{inline-size:14px;block-size:14px;flex:none;margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dsm-cursor-auth-option input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dsm-cursor-auth-option-copy{display:grid;gap:2px;min-inline-size:0}
.dsm-cursor-auth-option-copy strong{color:var(--dsw-alias-label-primary,#e6e6e6);font-size:12px;font-weight:500;line-height:18px}
.dsm-cursor-auth-option-copy>span{color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-auth-panel{display:grid;gap:8px;padding:10px 0 0;border-block-start:1px solid var(--dsw-alias-border-l2,#36373b)}
.dsm-cursor-auth-account{display:grid;gap:2px}
.dsm-cursor-auth-account-heading{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 12px}
.dsm-cursor-auth-connection{color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-auth-connection.is-ready{color:var(--dsw-alias-state-success-primary,#22a06b)}
.dsm-cursor-auth-connection.is-network,.dsm-cursor-auth-connection.is-permission,.dsm-cursor-auth-connection.is-unavailable{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-cursor-auth-account-name{margin:0;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:12px;font-weight:500;line-height:18px;overflow-wrap:anywhere}
.dsm-cursor-auth a{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;text-decoration:none}
.dsm-cursor-auth a:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-cursor-actions button:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777);background:var(--dsw-alias-bg-module-platform,#2a2b31)}
.dsm-cursor-actions .dsm-cursor-primary:not(:disabled),.dsm-cursor-auth a.dsm-cursor-primary{background:var(--dsw-alias-button-primary-fill,#e6e6e6);border-color:var(--dsw-alias-button-primary-fill,#e6e6e6);color:var(--dsw-alias-label-primary-foreground,#1b1c20)}
.dsm-cursor-actions .dsm-cursor-primary:hover:not(:disabled),.dsm-cursor-auth a.dsm-cursor-primary:hover{background:var(--dsw-alias-button-primary-hover,#ccc);border-color:var(--dsw-alias-button-primary-hover,#ccc)}
.dsm-cursor-auth-actions{flex-direction:row;align-items:center;gap:8px}
.dsm-cursor-auth-actions button,.dsm-cursor-auth-actions a{min-block-size:28px;font-size:11px;line-height:16px}
.dsm-cursor-auth-actions.is-login-flow .dsm-cursor-action-group{align-items:stretch;flex-direction:column}
.dsm-cursor-action-group{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-inline-size:0}
.dsm-cursor-action-group-end{margin-inline-start:auto;justify-content:flex-end}
.dsm-cursor-key-actions{grid-column:1/-1;justify-content:space-between}
.dsm-cursor-key-form>.dsm-cursor-key-actions{padding-block-start:0}
.dsm-cursor-actions .dsm-cursor-danger{color:var(--dsw-alias-state-error-primary,#ef4444);border-color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-cursor-actions .dsm-cursor-danger:hover:not(:disabled){color:var(--dsw-alias-state-error-primary,#ef4444);border-color:var(--dsw-alias-state-error-primary,#ef4444);background:var(--dsw-alias-bg-layer-3,#202126)}
.dsm-cursor-model-check input:disabled,.dsm-cursor-actions button:disabled{cursor:not-allowed;opacity:.45}
.dsm-cursor-meta{display:flex;flex-wrap:wrap;gap:2px 16px;margin:0;color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-meta div{display:flex;gap:5px;min-inline-size:0}
.dsm-cursor-meta dt{margin:0;white-space:nowrap}
.dsm-cursor-meta dd{margin:0;overflow-wrap:anywhere}
.dsm-cursor-help{margin:0;color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-key-form{display:grid;grid-template-columns:minmax(0,1fr);align-items:start;gap:8px}
.dsm-cursor-key-input-shell{display:flex;align-items:center;min-inline-size:0;min-block-size:30px;border:1px solid var(--dsw-alias-border-l4,#555);border-radius:6px;background:var(--dsw-alias-bg-layer-3,#202126)}
.dsm-cursor-key-input-shell:focus-within{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-cursor-key-input-shell>input,.dsm-cursor-key-input-shell>.dsm-cursor-field input{border:0;outline:0;box-shadow:none;min-inline-size:0;flex:1;background:transparent}
.dsm-cursor-key-input-shell>.dsm-cursor-saved-key{display:block;flex:1;min-inline-size:0;padding:5px 8px;color:var(--dsw-alias-label-primary,#e6e6e6);font-family:var(--ds-font-family-code,var(--dsw-font-family-mono,monospace));font-size:11px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;user-select:text}
.dsm-cursor-key-icons{display:flex;align-items:center;flex:none;padding-inline-end:4px;gap:1px}
.dsm-cursor-key-icons button{display:inline-flex;align-items:center;justify-content:center;inline-size:27px;block-size:27px;padding:4px;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-secondary,#ccc);cursor:pointer}
.dsm-cursor-key-icons button:hover:not(:disabled){background:var(--dsw-alias-bg-module-platform,#2a2b31);color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-cursor-key-icons button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dsm-cursor-key-icons button:disabled{cursor:not-allowed;opacity:.4}
.dsm-cursor-key-icons .dsm-cursor-icon-danger{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-cursor-key-icons svg{inline-size:15px;block-size:15px}
.dsm-cursor-key-form>[data-field="key-clear-status"]{grid-column:1/-1}
.dsm-cursor-key-form>[data-field="key-clear-status"]:empty{min-block-size:0}
.dsm-cursor-notice{display:none;margin:0;padding:5px 8px;border-inline-start:2px solid var(--dsw-alias-border-l4,#555);border-radius:4px;background:var(--dsw-alias-bg-layer-3,#202126);color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px;overflow-wrap:anywhere}
.dsm-cursor-notice:not(:empty){display:block}
.dsm-cursor-notice-ok{border-inline-start-color:var(--dsw-alias-state-success-primary,#22a06b)}
.dsm-cursor-notice-error{border-inline-start-color:var(--dsw-alias-state-error-primary,#ef4444);color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-cursor-notice-working{border-inline-start-color:var(--dsw-alias-brand-primary,#5686fe);color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsm-cursor-delegation,.dsm-cursor-models-form{display:flex;flex-direction:column;gap:10px;min-inline-size:0;border-block-start:1px solid var(--dsw-alias-border-l2,#36373b);padding-block-start:10px}
.dsm-cursor-delegation h3{margin:0}
.dsm-cursor-delegation>.dsm-cursor-field{max-inline-size:280px}
.dsm-cursor-delegation>.dsm-cursor-field select{min-block-size:28px;padding-block:3px}
.dsm-cursor-delegation>.dsm-cursor-model-check{justify-self:start}
.dsm-cursor-section-heading{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:6px 12px}
.dsm-cursor-section-heading>div:first-child{display:grid;gap:2px;min-width:0}
.dsm-cursor-section-heading h3{margin:0}
.dsm-cursor-models-title-row{display:flex;align-items:center;gap:6px;min-width:0}
.dsm-cursor-models-dirty{padding:1px 6px;border-radius:6px;background:var(--dsw-alias-state-warn-primary,#f59e0b);color:#1b1d22;font-size:10px;font-weight:600;line-height:16px;white-space:nowrap}
.dsm-cursor-models{display:flex;flex-direction:column;gap:0;margin:0;padding:0;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:8px;overflow:hidden}
.dsm-cursor-visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.dsm-cursor-model{display:flex;flex-direction:column;gap:5px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2,#232529);content-visibility:auto;contain-intrinsic-size:auto 5rem}
.dsm-cursor-model:not(.is-enabled) .dsm-cursor-model-name,.dsm-cursor-model:not(.is-enabled) .dsm-cursor-model-fixed{color:var(--dsw-alias-label-tertiary,#999)}
.dsm-cursor-model+.dsm-cursor-model{border-block-start:1px solid var(--dsw-alias-border-l2,#36373b)}
.dsm-cursor-model-heading{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;min-width:0}
.dsm-cursor-model-enabled-check{flex:1;min-width:0}
.dsm-cursor-model-enabled-check .dsm-cursor-model-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-cursor-model-check{display:inline-flex;align-items:center;gap:6px;min-block-size:20px;color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px;cursor:pointer}
.dsm-cursor-model-check:has(input:disabled){cursor:not-allowed}
.dsm-cursor-model-check input{accent-color:var(--dsw-alias-brand-primary,#5686fe);inline-size:13px;block-size:13px;flex:none;aspect-ratio:1;margin:0}
.dsm-cursor-model-name{color:var(--dsw-alias-label-primary,#e6e6e6);font-size:12px;font-weight:500;line-height:18px;overflow-wrap:anywhere}
.dsm-cursor-model-controls{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:4px 12px;min-width:0;flex:none;max-inline-size:100%}
.dsm-cursor-model-controls .dsm-cursor-field{display:grid;grid-template-columns:max-content minmax(48px,auto);align-items:center;gap:5px;flex:none;min-inline-size:0;max-inline-size:100%}
.dsm-cursor-model-controls .dsm-cursor-field label{flex:none;max-inline-size:12em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-cursor-model-controls .dsm-cursor-field select{inline-size:100%;max-inline-size:180px;min-inline-size:48px;min-block-size:24px;padding:1px 6px;border-radius:5px;font-size:11px;line-height:16px}
.dsm-cursor-model-fixed{flex:none;margin:0;color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-model-options{display:flex;align-items:center;flex-wrap:wrap;gap:4px 14px}
.dsm-cursor-model-option{padding:0}
.dsm-cursor-model-notes{display:grid;gap:2px;min-width:0;padding-inline-start:19px}
.dsm-cursor-save-actions{justify-content:flex-end;border-block-start:1px solid var(--dsw-alias-border-l2,#36373b);padding-block-start:10px}
/* 有未保存修改时，保存条吸在设置面板可视区底部。
 *
 * 模型目录可以有几十行，保存按钮原本跟着列表滚到最下面：改完顶部的模型还要把
 * 整页翻回去。（workbuddy / qoder / trae 的同族卡片都这么做，这里保持一致。）
 *
 * 只在 is-floating 时吸附——干净卡片底部常驻一条浮层会白挡内容。
 *
 * sticky 的滚动祖先由宿主提供（设置面板那一列自己滚），本插件不接管滚动，
 * 也就不写 height:100% 或 overflow。底色与分隔线是 sticky 的一部分：否则滚上来
 * 的模型行会从按钮缝里透出来。padding-block-end 让按钮不贴着内容边缘。 */
.dsm-cursor-save-actions.is-floating{position:sticky;bottom:0;z-index:2;padding-block-end:4px;background:var(--dsw-alias-bg-layer-2,#25262b);border-block-start:1px solid var(--dsw-alias-border-l2,#36373b)}
.dsm-cursor-save-actions>[data-field="models-draft-status"]{margin-inline-end:auto;color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-save-error{color:var(--dsw-alias-state-error-primary,#ef4444);font-size:11px;line-height:16px}
.dsm-cursor-delegation-progress{min-inline-size:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#ccc);font-size:11px;line-height:16px}
.dsm-cursor-model-label{display:inline-flex;align-items:center;gap:.4rem;min-inline-size:0}
.dsm-cursor-model-capsule,.dsm-cursor-model-host-badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;line-height:1.4}
.dsm-cursor-model-capsule{color:var(--dsw-alias-label-secondary,#ccc);background:var(--dsw-alias-bg-module-platform,#2a2b31)}
@container (max-width:480px){
  .dsm-cursor-auth-options{grid-template-columns:minmax(0,1fr)}
  .dsm-cursor-key-form>.dsm-cursor-actions{padding-block-start:0}
  .dsm-cursor-action-group-end{margin-inline-start:0}
  .dsm-cursor-model-controls{justify-content:flex-start;row-gap:4px}
  .dsm-cursor-model-controls .dsm-cursor-field{max-inline-size:100%}
  .dsm-cursor-model-controls .dsm-cursor-field select{max-inline-size:min(180px,calc(100cqw - 140px))}
  .dsm-cursor-model-notes{padding-inline-start:0}
}
@media (pointer:coarse){
  .dsm-cursor-field input,.dsm-cursor-field select{min-block-size:40px}
  .dsm-cursor-key-icons button{inline-size:36px;block-size:36px}
  .dsm-cursor-actions button,.dsm-cursor-auth-actions a{min-block-size:40px}
  .dsm-cursor-auth-option{min-block-size:44px;box-sizing:border-box}
  .dsm-cursor-model-check{min-block-size:40px}
  .dsm-cursor-model-controls .dsm-cursor-field select{min-block-size:36px}
}
`
