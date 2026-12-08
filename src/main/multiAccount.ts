/*
 * Discord+, a fork of Vencord
 * Copyright (c) 2023 Vendicated and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { app, BrowserWindow, Input } from "electron";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";

// Imported as a namespace (not destructured) so we always read the current
// value at call time — patcher.ts only assigns this once the real Discord
// window is constructed, well after this module is first evaluated.
import * as patcher from "./patcher";

// The main window plus up to four more, each with its own saved login.
const MAX_ACCOUNTS = 5;
// Account 2 keeps the partition name it always had, so its login survives.
const partitionOf = (n: number) => `persist:discordplus-account${n}`;

// input.code is the physical key position (layout-independent), unlike
// input.key which reflects the shifted character (e.g. "@" for Shift+2).
// Ctrl+Shift+2: next account. Ctrl+Shift+3: add one. Ctrl+Shift+4: drop the current one.
function shortcutOf(input: Input) {
    if (input.type !== "keyDown" || !(input.control || input.meta) || !input.shift) return null;
    if (input.code === "Digit2") return nextAccount;
    if (input.code === "Digit3") return addAccount;
    if (input.code === "Digit4") return removeAccount;
    return null;
}

function listenForShortcuts(win: BrowserWindow) {
    win.webContents.on("before-input-event", (event, input) => {
        const action = shortcutOf(input);
        if (!action) return;
        event.preventDefault();
        if (!input.isAutoRepeat) action();
    });
}

let mainWindow: BrowserWindow | null = null;
const extraWindows = new Map<number, BrowserWindow>();
let isQuitting = false;
let creatingExtraWindow = false;
// Which account is on screen (1 is the main window). Tracked here instead of asking
// isFocused(), which is unreliable right after a hide()/show().
let active = 1;
// How many accounts are in the rotation, remembered between restarts.
let count: number | undefined;

const countFile = () => join(app.getPath("userData"), "discordplus-accounts.json");

function getCount() {
    if (count === undefined) {
        try {
            const saved = Number(JSON.parse(readFileSync(countFile(), "utf-8")).count);
            count = Number.isInteger(saved) ? Math.min(Math.max(saved, 1), MAX_ACCOUNTS) : 2;
        } catch {
            count = 2;
        }
    }
    return count;
}

function setCount(n: number) {
    count = n;
    try {
        writeFileSync(countFile(), JSON.stringify({ count: n }));
    } catch (e) {
        console.error("[MultiAccount] could not save the account count:", e);
    }
}

function createExtraWindow(account: number) {
    creatingExtraWindow = true;

    // Vencord's preload.js does `require(process.env.DISCORD_PRELOAD)` to chain
    // into Discord's own native preload after it sets itself up. This env var is
    // read at the moment the new renderer process spawns below, so it must be
    // set synchronously right before the constructor call — same trick patcher.ts
    // uses for the real window.
    if (patcher.discordPreloadPath) {
        process.env.DISCORD_PRELOAD = patcher.discordPreloadPath;
    }

    const win = new BrowserWindow({
        width: 1280,
        height: 800,
        show: false,
        autoHideMenuBar: true,
        webPreferences: {
            partition: partitionOf(account),
            preload: join(__dirname, "preload.js"),
            contextIsolation: true,
            sandbox: false
        }
    });

    win.webContents.on("did-fail-load", (_e, code, desc) => {
        console.error(`[MultiAccount] account ${account} failed to load:`, code, desc);
    });
    listenForShortcuts(win);

    creatingExtraWindow = false;

    win.loadURL("https://discord.com/app");

    // Closing this window (Alt+F4 / titlebar X) should just hide it, like the
    // main Discord window minimizing to tray, not tear down the whole session.
    win.on("close", e => {
        if (isQuitting) return;
        e.preventDefault();
        showAccount(1);
    });

    return win;
}

function windowFor(account: number) {
    if (account === 1) return mainWindow!;
    let win = extraWindows.get(account);
    if (!win || win.isDestroyed()) {
        win = createExtraWindow(account);
        extraWindows.set(account, win);
    }
    return win;
}

function showAccount(account: number) {
    if (!mainWindow || mainWindow.isDestroyed()) return;

    const win = windowFor(account);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    for (const other of [mainWindow, ...extraWindows.values()]) {
        if (other !== win && !other.isDestroyed()) other.hide();
    }
    active = account;
}

function nextAccount() {
    showAccount(active % getCount() + 1);
}

function addAccount() {
    if (getCount() >= MAX_ACCOUNTS) return;
    setCount(getCount() + 1);
    showAccount(getCount());
}

// Takes the last account out of the rotation. Its login stays on disk, so adding it back restores it.
function removeAccount() {
    const last = getCount();
    if (last === 1 || active !== last) return;
    setCount(last - 1);
    showAccount(1);
    extraWindows.get(last)?.destroy();
    extraWindows.delete(last);
}

export function initMultiAccount() {
    // Discord creates a splash/loading window before the real main window,
    // which gets destroyed once the real one is ready. Keep tracking the
    // latest non-destroyed window (skipping our own extra windows) so we
    // always end up pointing at the real main window.
    app.on("browser-window-created", (_e, win) => {
        if (creatingExtraWindow) return;
        // Only the real Discord window counts. Pop-outs, DevTools and the splash
        // screen used to replace it here, and the shortcut then hid the wrong window.
        const claim = () => {
            if (win.isDestroyed()) return;
            const url = win.webContents.getURL();
            if (/^https:\/\/([a-z]+\.)?discord\.com\/(app|channels|login)/.test(url)) mainWindow = win;
        };
        win.webContents.on("did-navigate", claim);
        win.webContents.on("did-finish-load", claim);
        listenForShortcuts(win);

        win.once("closed", () => {
            if (mainWindow === win) mainWindow = null;
        });
    });

    app.on("before-quit", () => {
        isQuitting = true;
    });
}
