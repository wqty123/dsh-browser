/** Embedded closed-shadow card chrome and viewport placement, shared by every carrier. */
export const AUTOFILL_DROPDOWN_UI = `
  let hostNode;
  let shadow;
  let listNode;
  let boxNode;
  let countNode;
  const svgIcon = kind => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(ns, kind === 'ring' ? 'circle' : 'path');
    if (kind === 'ring') {
      shape.setAttribute('cx', '12'); shape.setAttribute('cy', '12'); shape.setAttribute('r', '10');
    } else shape.setAttribute('d', kind === 'trash' ? 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7'
      : kind === 'shield' ? 'M12 2l8 4v6c0 5-8 10-8 10S4 17 4 12V6l8-4Zm-3 9h6v6H9v-6Zm1 0V9a2 2 0 0 1 4 0v2'
        : 'M14 13a6 6 0 1 0-3-3l-9 9v3h3l2-2v-2h2v-2h2l3-3Z');
    svg.appendChild(shape);
    return svg;
  };
  const ui = () => {
    if (hostNode !== undefined && document.documentElement.contains(hostNode)) return { hostNode, shadow, listNode };
    hostNode = document.createElement('div');
    hostNode.setAttribute('data-dsh-autofill', '');
    hostNode.style.cssText = 'position:fixed;z-index:2147483647;display:none;';
    shadow = hostNode.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = ':host{all:initial;color-scheme:light dark}.box{box-sizing:border-box;display:flex;flex-direction:column;font:13px/1.4 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;background:#fff;color:#202124;border:1px solid #d6d8de;border-radius:8px;box-shadow:0 4px 12px #1f232826,0 12px 28px #1f232814;width:100%;max-height:280px;overflow:hidden}'
      + '.header{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none;padding:9px 12px;background:#f7f8fa;border-bottom:1px solid #e3e4e8;font-size:12px;font-weight:600}.count{flex:none;border:1px solid #d6d8de;border-radius:12px;padding:1px 6px;color:#656a74;font-size:10px;font-weight:400;font-variant-numeric:tabular-nums}'
      + '.list{overflow-y:auto;overscroll-behavior:contain;min-height:0;scrollbar-width:thin}.row{display:flex;align-items:center;gap:10px;min-height:48px;box-sizing:border-box;padding:9px 12px;border-bottom:1px solid #ebecf0;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.row:last-child{border-bottom:0}'
      + '.row.active,.row:hover{background:#f0f1f4}'
      + '.main{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}'
      + '.sub{display:block;font-size:11px;color:#747982;overflow:hidden;text-overflow:ellipsis}.icon{width:16px;height:16px;flex:none;color:#747982}'
      + '.tag{font-size:10px;color:#57606a;border:1px solid #d0d7de;border-radius:8px;padding:0 6px;flex:none}'
      + '.remove{display:flex;align-items:center;justify-content:center;width:24px;height:26px;border:0;border-radius:4px;background:transparent;color:#747982;cursor:pointer;padding:0;flex:none}.remove:hover{background:#e3e4e8;color:#202124}.remove svg{width:16px;height:16px}'
      + '.code{font-variant-numeric:tabular-nums;font-weight:600;font-size:17px;letter-spacing:1px}.timer{position:relative;display:grid;place-items:center;width:30px;height:30px;flex:none;color:#747982;font-size:9px;font-variant-numeric:tabular-nums}.timer svg{position:absolute;inset:0;width:30px;height:30px;transform:rotate(-90deg)}'
      + '@media (prefers-color-scheme:dark){.box{background:#202226;color:#f0f1f3;border-color:#41434b;box-shadow:0 4px 12px #0005,0 12px 28px #0003}.header{background:#25272c;border-color:#3a3c43}.count{border-color:#41434b;color:#a7abb4}.row{border-color:#383a41}.row.active,.row:hover{background:#2d3036}.sub,.icon,.timer{color:#a7abb4}.tag{color:#a7abb4;border-color:#474c54}.remove{color:#a7abb4}.remove:hover{background:#383a41;color:#f0f1f3}}';
    shadow.appendChild(style);
    boxNode = document.createElement('div');
    boxNode.className = 'box';
    const header = document.createElement('div');
    header.className = 'header';
    header.textContent = 'Saved Accounts & Keys';
    countNode = document.createElement('span');
    countNode.className = 'count';
    header.appendChild(countNode);
    boxNode.appendChild(header);
    listNode = document.createElement('div');
    listNode.className = 'list';
    listNode.setAttribute('role', 'listbox');
    listNode.setAttribute('aria-label', 'Autofill suggestions');
    boxNode.appendChild(listNode);
    shadow.appendChild(boxNode);
    (document.documentElement || document.body || document).appendChild(hostNode);
    return { hostNode, shadow, listNode };
  };
  const position = () => {
    if (!dropdown.open || dropdown.input === undefined) return;
    const rect = dropdown.input.getBoundingClientRect();
    const parts = ui();
    const viewport = window.visualViewport;
    const left = viewport ? viewport.offsetLeft : 0;
    const top = viewport ? viewport.offsetTop : 0;
    const width = viewport ? viewport.width : window.innerWidth;
    const height = viewport ? viewport.height : window.innerHeight;
    if (rect.bottom <= top || rect.top >= top + height || rect.right <= left || rect.left >= left + width || !visible(dropdown.input)) { closeDropdown(); return; }
    parts.hostNode.style.width = Math.max(0, Math.min(340, width - 8)) + 'px';
    boxNode.style.maxHeight = '280px';
    const below = Math.max(0, top + height - rect.bottom - 8);
    const above = Math.max(0, rect.top - top - 8);
    const naturalHeight = parts.hostNode.getBoundingClientRect().height;
    const upward = naturalHeight > below && above > below;
    boxNode.style.maxHeight = Math.min(280, upward ? above : below) + 'px';
    const bounds = parts.hostNode.getBoundingClientRect();
    parts.hostNode.style.top = Math.max(top + 4, Math.min(top + height - bounds.height - 4, upward ? rect.top - bounds.height - 4 : rect.bottom + 4)) + 'px';
    parts.hostNode.style.left = Math.max(left + 4, Math.min(left + width - bounds.width - 4, rect.left)) + 'px';
  };
`
