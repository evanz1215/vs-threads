import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ThreadsFeedViewProvider } from './feedView';
import { ThreadsClient } from './threadsClient';

const SECRET_KEY = 'vsThreads.cookieRaw';

function findDetectedCookieFile(context: vscode.ExtensionContext): string | null {
  const dirs: string[] = [];
  for (const wf of vscode.workspace.workspaceFolders || []) {
    dirs.push(wf.uri.fsPath);
  }
  dirs.push(context.extensionUri.fsPath);

  for (const dir of dirs) {
    try {
      const files = fs.readdirSync(dir);
      const hit = files.find(f => /cookies?\.(txt|json)$/i.test(f));
      if (hit) {
        return path.join(dir, hit);
      }
    } catch {
      // Ignore unreadable directory
    }
  }
  return null;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const client = new ThreadsClient();

  const saved = await context.secrets.get(SECRET_KEY);
  if (saved) {
    try {
      client.setCookieInput(saved);
    } catch {
      await context.secrets.delete(SECRET_KEY);
    }
  }

  let provider: ThreadsFeedViewProvider;

  const saveAndApplyCookie = async (raw: string): Promise<void> => {
    const parsed = client.setCookieInput(raw);
    await context.secrets.store(SECRET_KEY, raw);
    const sessionHint = parsed.hasSessionId ? '含 sessionid (完整登入)' : '缺少 sessionid (可能僅公開內容)';
    vscode.window.showInformationMessage(`Threads Cookie 已加密儲存（共 ${parsed.count} 個欄位，${sessionHint}）`);
    await provider.refresh();
  };

  const handleImportCookie = async (mode?: 'quick' | 'clipboard' | 'file' | 'detected'): Promise<void> => {
    try {
      let chosen = mode;
      const detectedPath = findDetectedCookieFile(context);

      if (!chosen || chosen === 'quick') {
        const items: Array<vscode.QuickPickItem & { id: 'detected' | 'file' | 'clipboard' }> = [];
        if (detectedPath) {
          items.push({
            id: 'detected',
            label: `$(file-text) 直接匯入 ${path.basename(detectedPath)}`,
            description: '偵測到專案內的 Cookie 檔案',
          });
        }
        items.push(
          {
            id: 'file',
            label: '$(folder-opened) 選擇 Cookie 檔案 (.txt / .json)',
            description: '支援 Netscape cookies.txt 與 Cookie-Editor JSON',
          },
          {
            id: 'clipboard',
            label: '$(clippy) 從剪貼簿匯入',
            description: '直接讀取剛複製的 JSON、cookies.txt 或 key=value 字串',
          }
        );
        const pick = await vscode.window.showQuickPick(items, {
          placeHolder: '選擇匯入 Threads Cookie 的方式（將存入 VS Code SecretStorage）',
        });
        if (!pick) return;
        chosen = pick.id;
      }

      if (chosen === 'detected' && detectedPath) {
        const raw = fs.readFileSync(detectedPath, 'utf8');
        await saveAndApplyCookie(raw);
      } else if (chosen === 'file') {
        const defaultUri = vscode.workspace.workspaceFolders?.[0]?.uri || context.extensionUri;
        const uris = await vscode.window.showOpenDialog({
          canSelectMany: false,
          defaultUri,
          openLabel: '匯入 Cookie',
          filters: {
            'Cookie Files': ['txt', 'json'],
            'All Files': ['*'],
          },
        });
        if (!uris || uris.length === 0) return;
        const raw = fs.readFileSync(uris[0].fsPath, 'utf8');
        await saveAndApplyCookie(raw);
      } else if (chosen === 'clipboard') {
        const raw = await vscode.env.clipboard.readText();
        await saveAndApplyCookie(raw);
      }
    } catch (err: any) {
      vscode.window.showErrorMessage(`匯入 Cookie 失敗：${err?.message || err}`);
    }
  };

  provider = new ThreadsFeedViewProvider(
    context,
    client,
    handleImportCookie,
    () => findDetectedCookieFile(context)
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ThreadsFeedViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('vsThreads.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('vsThreads.search', () => provider.openSearch()),
    vscode.commands.registerCommand('vsThreads.openLink', () => provider.openLink()),
    vscode.commands.registerCommand('vsThreads.toggleStealth', () => provider.toggleStealth()),
    vscode.commands.registerCommand('vsThreads.importCookie', () => handleImportCookie('quick')),
    vscode.commands.registerCommand('vsThreads.clearCookie', async () => {
      await context.secrets.delete(SECRET_KEY);
      client.clearCookies();
      provider.syncState();
      vscode.window.showInformationMessage('已清除儲存的 Threads Cookie');
    })
  );
}

export function deactivate(): void {}
