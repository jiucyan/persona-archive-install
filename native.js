export function createNativeApi(context, personas, tavern, ensureImageFormatSupported) {
    const settings = () => context().powerUserSettings;
    const hasPersona = id => Object.hasOwn(settings().personas, id);
    const originalAvatarUrl = id => '/User%20Avatars/' + encodeURIComponent(id);

    function getPersona(id) {
        if (!hasPersona(id)) return null;
        const data = settings().persona_descriptions[id];
        const descriptor = data && typeof data === 'object' ? data : { description: data };
        return {
            ...descriptor,
            avatar: id,
            avatar_id: id,
            name: settings().personas[id],
            title: descriptor.title ?? '',
            description: descriptor.description ?? '',
        };
    }

    async function uploadAvatar(id, source) {
        let blob = source;
        if (!(source instanceof Blob)) {
            const url = source ? originalAvatarUrl(source) : tavern.default_user_avatar;
            const image = await fetch(url, { cache: 'no-store' });
            if (!image.ok) throw Error('读取头像原图失败（HTTP ' + image.status + '）');
            blob = await image.blob();
        }
        const form = new FormData();
        const file = blob instanceof File ? blob : new File([blob], 'avatar', { type: blob.type });
        form.append('avatar', await ensureImageFormatSupported(file), 'avatar.png');
        form.append('overwrite_name', id);
        const response = await fetch('/api/avatars/upload', {
            method: 'POST',
            headers: context().getRequestHeaders({ omitContentType: true }),
            body: form,
        });
        if (!response.ok) throw Error('上传头像失败（HTTP ' + response.status + '）');
        if ((await response.json()).path !== id) throw Error('酒馆返回了不同的头像 ID，请在原生面板核对。');
    }

    async function refreshChatAvatar(id) {
        const original = new URL(originalAvatarUrl(id), document.baseURI);
        const thumbnail = new URL(context().getThumbnailUrl('persona', id), document.baseURI);
        const revision = String(Date.now());
        for (const img of document.querySelectorAll('#chat .mes[is_user="true"] .avatar img[src]')) {
            const src = new URL(img.src);
            if (src.origin !== original.origin) continue;
            const isThumbnail = src.pathname === thumbnail.pathname && src.searchParams.get('type') === 'persona' && src.searchParams.get('file') === id;
            if (src.pathname !== original.pathname && !isThumbnail) continue;
            src.searchParams.set('t', revision);
            img.src = src.href;
        }
        await Promise.all([original, thumbnail].map(url => fetch(url.href, { cache: 'reload' })));
    }

    async function refreshNativeList() {
        try { await personas.getUserAvatars(true); }
        catch (error) { console.warn('[Persona Archive] 人设已保存，原生列表刷新失败', error); }
    }

    async function createPersona(name, data, { render } = {}) {
        const id = data.avatar_id;
        if (!/^pa-[a-zA-Z0-9-]+\.png$/.test(id) || hasPersona(id)) throw Error('新建人设 ID 无效或已存在');
        await uploadAvatar(id, data.avatar);
        await personas.initPersona(id, name, data.description, data.title, data);
        if (render !== 'none') await refreshNativeList();
        return getPersona(id);
    }

    async function updatePersonaWith(id, update, { deferSave = false } = {}) {
        const previous = getPersona(id);
        if (!previous) throw Error('要编辑的人设已不存在');
        const next = await update({ ...previous });
        const descriptorKeys = ['title', 'description', 'position', 'depth', 'role', 'lorebook'];
        const edited = descriptorKeys.filter(key => next[key] !== undefined && next[key] !== previous[key]);
        const avatarChanged = next.avatar !== previous.avatar;
        if (avatarChanged) await uploadAvatar(id, next.avatar);
        const current = getPersona(id);
        if (!current) throw Error('人设已在其他操作中删除');
        const state = settings();
        const renamed = next.name !== previous.name && next.name !== current.name;
        if (renamed) {
            state.personas[id] = next.name;
            if (personas.user_avatar === id) tavern.setUserName(next.name, { toastPersonaNameChange: false });
        }
        if (edited.length) {
            const existing = state.persona_descriptions[id];
            const descriptor = existing && typeof existing === 'object' ? existing : { description: current.description };
            for (const key of edited) descriptor[key] = next[key];
            state.persona_descriptions[id] = descriptor;
            if (personas.user_avatar === id) {
                state.persona_description = descriptor.description;
                for (const key of ['position', 'depth', 'role', 'lorebook']) {
                    if (descriptor[key] !== undefined) state['persona_description_' + key] = descriptor[key];
                }
                personas.setPersonaDescription();
            }
        }
        const c = context();
        if (!deferSave) c.saveSettingsDebounced();
        if (renamed) {
            await c.eventSource.emit(c.eventTypes.PERSONA_RENAMED, { avatarId: id, oldName: current.name, newName: next.name });
        }
        await c.eventSource.emit(c.eventTypes.PERSONA_UPDATED, id);
        if (avatarChanged) {
            try { await refreshChatAvatar(id); }
            catch (error) { console.warn('[Persona Archive] 头像已保存，聊天头像刷新失败', error); }
        }
        await refreshNativeList();
        return getPersona(id);
    }

    async function persistDetail(key, { id, persona, card, folder, avatarRevision }) {
        const expectedCard = JSON.stringify([card, folder, avatarRevision]);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        // SillyTavern handles POST errors internally. Read the stored snapshot to
        // distinguish a completed save from one that only updated the browser.
        let snapshot;
        try {
            const timeout = new Promise((_, reject) => {
                controller.signal.addEventListener('abort', () => reject(Error('等待酒馆保存超时，请重试')), { once: true });
            });
            const readSavedSettings = async () => {
                await tavern.saveSettings();
                if (controller.signal.aborted) return null;
                const response = await fetch('/api/settings/get', {
                    method: 'POST',
                    headers: context().getRequestHeaders(),
                    body: '{}',
                    cache: 'no-store',
                    signal: controller.signal,
                });
                if (!response.ok) throw Error('酒馆设置回读失败（HTTP ' + response.status + '），请重试');
                return (await response.json()).settings;
            };
            snapshot = await Promise.race([readSavedSettings(), timeout]);
        } finally {
            clearTimeout(timer);
        }
        const stored = snapshot ? JSON.parse(snapshot) : null;
        const archive = stored?.extension_settings?.[key];
        const power = stored?.power_user;
        const descriptor = power?.persona_descriptions?.[id];
        const fieldsMatch = power?.personas?.[id] !== undefined && Object.entries(persona).every(([field, value]) =>
            (field === 'name' ? power.personas[id] : descriptor?.[field]) === value);
        const cardMatches = archive && JSON.stringify([archive.cards?.[id], archive.members?.[id] ?? '', archive.avatarRevisions?.[id]]) === expectedCard;
        if (!fieldsMatch || !cardMatches) throw Error('酒馆尚未确认人设和卡面已保存，请重试');
    }

    return {
        personas,
        createPersona,
        getPersona,
        updatePersonaWith,
        persistDetail,
        getCardAvatarPath: originalAvatarUrl,
        getPersonaIds: () => Object.keys(settings().personas),
        getCurrentPersonaId: () => personas.user_avatar,
        getWorldbookNames: () => context().getWorldInfoNames(),
    };
}
