// A question in the middle of the page (SFM-379, user 2026-11-29: "make the ask if delete as a nice pop up not
// currently at the top") instead of the browser's confirm() box at the top of the window.
//
//   if (!await askConfirm('Delete the analysis "X" with its 3 fault tree(s)?', { ok: 'Delete', danger: true })) return;
//
// Resolves true for the OK button, false for Cancel, Esc or a click beside the box. The OK button has the focus, so
// Enter answers it. Loaded by base.html and by pages that also run in a standalone build (manual_fta.html).
(() => {
    if (window.askConfirm) return;                      // loaded twice (base.html and the page): one is enough

    window.askConfirm = function askConfirm(text, { title = '', ok = 'OK', cancel = 'Cancel', danger = false } = {}) {
        return new Promise(resolve => {
            const dialog = document.createElement('dialog');
            dialog.className = 'ask-dialog';
            dialog.innerHTML = '<form method="dialog"><h3 class="ask-title"></h3><p class="ask-text"></p>'
                + '<div class="ask-buttons"><button type="submit" value="cancel" class="secondary ask-cancel"></button>'
                + '<button type="submit" value="ok" class="ask-ok"></button></div></form>';
            const head = dialog.querySelector('.ask-title');
            head.textContent = title;
            head.hidden = !title;
            dialog.querySelector('.ask-text').textContent = text;
            dialog.querySelector('.ask-cancel').textContent = cancel;
            const okButton = dialog.querySelector('.ask-ok');
            okButton.textContent = ok;
            if (danger) okButton.classList.add('danger-solid');
            // a click on the backdrop (outside the box) is a Cancel
            dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close('cancel'); });
            dialog.addEventListener('close', () => { resolve(dialog.returnValue === 'ok'); dialog.remove(); });
            document.body.append(dialog);
            dialog.returnValue = '';
            dialog.showModal();
            okButton.focus();
        });
    };
})();
