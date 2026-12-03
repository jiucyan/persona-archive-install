async function start() {
    const [{ default: mount }, { createNativeApi }, personas, tavern, { ensureImageFormatSupported }] = await Promise.all([
        import('./archive.js'),
        import('./native.js'),
        import('/scripts/personas.js'),
        import('/script.js'),
        import('/scripts/utils.js'),
    ]);
    const context = () => SillyTavern.getContext();
    await mount(createNativeApi(context, personas, tavern, ensureImageFormatSupported));
}

const { eventSource, eventTypes } = SillyTavern.getContext();
eventSource.once(eventTypes.APP_READY, () => {
    void start().catch(error => {
        console.error('[Persona Archive] 扩展启动失败', error);
        window.toastr?.error('人设收藏册启动失败，请检查扩展文件是否完整。');
    });
});
