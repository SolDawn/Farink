import { abilityAccessCtrl, bundleManager, common, Permissions, wantAgent } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { Environment, fileIo, fileUri, picker } from '@kit.CoreFileKit';
import { unifiedDataChannel, uniformTypeDescriptor, uniformDataStruct } from '@kit.ArkData';
import { asset } from '@kit.AssetStoreKit';
import { resourceManager } from '@kit.LocalizationKit';
import { notificationManager } from '@kit.NotificationKit';
import { TerminalService } from 'libfarink_native.so';
import { BackgroundWindow } from './BackgroundWindow';
import { TransferActivity } from '../TransferActivity';

const HOST: string = 'farink.invalid';
const ORIGIN: string = `https://${HOST}`;
const PAGE: string = `${ORIGIN}/index.html`;
const PROXY: string = 'FarinkNative';
const PERMISSION: string = '{"javascriptProxyPermission":{"urlPermissionList":[' +
  '{"scheme":"https","host":"farink.invalid","port":"","path":""}]}}';
const CSP: string = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

interface HostArgs {
  language?: string;
  page?: string;
  text?: string;
  url?: string;
  secret?: string;
  connectionId?: string;
  preferences?: Object;
}

interface LocalRoot {
  name: string;
  path: string;
  kind: string;
}

interface StringReply {
  ok: boolean;
  value?: string | null;
}

interface CredentialIdsReply {
  ok: boolean;
  value?: string[];
}

interface ImportedKeyArgs {
  name: string;
  content: string;
}

interface ImportedKeyRequest {
  command: string;
  args: ImportedKeyArgs;
}

interface HostRequest {
  retainReply?: boolean;
  command: string;
  args?: HostArgs;
}

interface WindowState {
  custom: boolean;
  maximized: boolean;
}

interface WindowStateReply {
  ok: boolean;
  value: WindowState;
}

function isMaximized(mainWindow: window.Window): boolean {
  let status: window.WindowStatusType;
  try {
    status = mainWindow.getWindowStatus();
  } catch (error) {
    throw new Error('Window state unavailable');
  }
  return status === window.WindowStatusType.MAXIMIZE || status === window.WindowStatusType.FULL_SCREEN;
}

async function toggleMaximize(mainWindow: window.Window): Promise<void> {
  try {
    if (isMaximized(mainWindow)) await mainWindow.recover();
    else await mainWindow.maximize();
  } catch (error) {
    throw new Error('Cannot change window size: ' + (error as Error).message);
  }
}

class TerminalBridge {
  private active: boolean = true;
  private exiting: boolean = false;
  private readonly service: TerminalService;
  private readonly controller: webview.WebviewController;
  private readonly backgroundWindow: BackgroundWindow;

  private readonly context: common.UIAbilityContext;
  private completed = new Map<number, string>();
  private dropBusy: boolean = false;
  private webX: number = 0;
  private webY: number = 0;
  private dropCleanup?: Promise<string>;
  private hasStagedDrop: boolean = false;

  setWebOrigin(x: number, y: number): void {
    this.webX = x;
    this.webY = y;
  }

  notifyResume(): void {
    this.controller.runJavaScript("window.farinkNativeResume?.()")
      .catch((error: Error) => console.warn('Farink resume: ' + error.message));
  }

  async fileDrag(type: string, event: DragEvent): Promise<void> {
    if (!this.active) return;
    try {
      const detail = JSON.stringify({ type, x: event.getWindowX() - this.webX, y: event.getWindowY() - this.webY });
      await this.controller.runJavaScript(
        `window.dispatchEvent(new CustomEvent('farink-file-drop',{detail:${detail}}))`);
    } catch (error) {
      console.warn('Farink drag: ' + (error as Error).message);
    }
  }

  async dropFiles(event: DragEvent): Promise<void> {
    if (!this.active || this.dropBusy) return;
    this.dropBusy = true;
    const paths: string[] = [];
    let staging = '';
    try {
      const records: unifiedDataChannel.UnifiedRecord[] = event.getData().getRecords();
      const uris: string[] = [];
      for (const record of records) {
        let uri: string = '';
        if (record.getTypes().includes(uniformTypeDescriptor.UniformDataType.FILE_URI)) {
          uri = (record.getEntry(uniformTypeDescriptor.UniformDataType.FILE_URI) as uniformDataStruct.FileUri).oriUri;
        } else if (record instanceof unifiedDataChannel.File) {
          uri = record.uri;
        }
        if (uri.startsWith('file://') && !uris.includes(uri)) uris.push(uri);
      }
      if (uris.length === 0) return;
      const detail = JSON.stringify({ type: 'prepare', x: event.getWindowX() - this.webX, y: event.getWindowY() - this.webY });
      const accepted = await this.controller.runJavaScript(
        `window.dispatchEvent(new CustomEvent('farink-file-drop',{cancelable:true,detail:${detail}}))`);
      if (accepted !== 'false') return;
      await this.dropCleanup;
      if (!this.active) return;
      // Keep a sandbox copy so queue retries can read files after the drag URI grant expires.
      const batch = this.context.filesDir + '/farink/files/.farink-cache/drop-' + util.generateRandomUUID();
      await fileIo.mkdir(batch, true);
      staging = batch;
      for (const uri of uris) {
        const name = new fileUri.FileUri(uri).name;
        if (!name || name === '.' || name === '..' || name.includes('/')) continue;
        const itemDir = batch + '/' + util.generateRandomUUID();
        await fileIo.mkdir(itemDir);
        const destination = itemDir + '/' + name;
        await fileIo.copy(uri, fileUri.getUriFromPath(destination));
        paths.push(destination);
      }
      if (!this.active || paths.length === 0) throw new Error('No usable drop');
      this.hasStagedDrop = true;
      staging = ''; // The queue may now own the files, even if ArkWeb drops the reply.
      await this.controller.runJavaScript(
        `window.dispatchEvent(new CustomEvent('farink-file-drop',{detail:{type:'drop',paths:${JSON.stringify(paths)}}}))`);
    } catch (error) {
      if (this.active) {
        await this.controller.runJavaScript(
          "window.dispatchEvent(new CustomEvent('farink-file-drop',{detail:{type:'leave',error:'无法读取拖入的文件，请重新拖入或通过上传菜单选择文件'}}))"
        ).catch(() => {});
      }
      console.warn('Farink file drop: ' + (error as Error).message);
    } finally {
      if (staging) await fileIo.rmdir(staging).catch(() => {});
      this.dropBusy = false;
    }
  }

  constructor(context: common.UIAbilityContext, controller: webview.WebviewController) {
    this.service = new TerminalService(context.filesDir + '/farink');
    this.controller = controller;
    this.context = context;
    this.backgroundWindow = new BackgroundWindow(context);
  }

  asksBeforeClosing(): boolean {
    return this.active && !this.exiting;
  }

  private async exit(): Promise<void> {
    if (this.exiting) return;
    this.exiting = true;
    try {
      await this.service.request('{"command":"shutdown"}');
    } catch (error) {
      // A host that cannot answer must not leave the window stuck open.
      console.warn('Farink shutdown: ' + (error as Error).message);
    }
    try {
      this.backgroundWindow.dispose();
      await this.context.terminateSelf();
    } catch (error) {
      this.exiting = false;
      throw new Error('Cannot exit Farink: ' + (error as Error).message);
    }
  }

  request(id: number, payload: string): void {
    if (!this.active || !Number.isSafeInteger(id) || id < 1) return;
    if (payload === 'replay') {
      const cached = this.completed.get(id);
      if (cached !== undefined) this.deliver(id, cached);
      return;
    }
    this.respond(id, payload);
  }

  private async respond(id: number, payload: string): Promise<void> {
    let reply: string;
    let retain = false;
    try {
      const request = JSON.parse(payload) as HostRequest;
      retain = request.retainReply === true;
      switch (request.command) {
        case 'request_system_notifications':
          if (!await notificationManager.isNotificationEnabled()) {
            await notificationManager.requestEnableNotification(this.context);
          }
          reply = await notificationManager.isNotificationEnabled() ? '{"ok":true,"value":true}' : '{"ok":true,"value":false}';
          break;
        case 'show_system_notification': {
          const message = request.args?.text ?? '';
          if (message.length === 0 || message.length > 128 || !await notificationManager.isNotificationEnabled()) {
            reply = '{"ok":true,"value":false}';
            break;
          }
          const page = request.args?.page;
          const notice: notificationManager.NotificationRequest = {
            id: id % 1000000000,
            content: {
              notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
              normal: { title: 'Farink', text: message }
            }
          };
          try {
            notice.wantAgent = await wantAgent.getWantAgent({
              wants: [{ bundleName: this.context.abilityInfo.bundleName, abilityName: 'EntryAbility',
                parameters: { farinkPage: page === 'transfers' || page === 'overview' ? page : '' } }],
              operationType: wantAgent.OperationType.START_ABILITY,
              requestCode: page === 'transfers' ? 1 : page === 'overview' ? 2 : 3,
              wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
            });
          } catch (error) {
            console.warn('Farink notification action: ' + (error as Error).message);
          }
          await notificationManager.publish(notice);
          reply = '{"ok":true,"value":true}';
          break;
        }
        case 'get_version':
          reply = this.success(bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT).versionName);
          break;
        case 'window_state':
          const mainWindow = await window.getLastWindow(this.context);
          const stateReply: WindowStateReply = {
            ok: true,
            value: { custom: AppStorage.get<boolean>('farinkCustomTitleBar') === true,
              maximized: isMaximized(mainWindow) }
          };
          reply = JSON.stringify(stateReply);
          break;
        case 'window_minimize':
          await (await window.getLastWindow(this.context)).minimize();
          reply = '{"ok":true,"value":null}';
          break;
        case 'window_background':
          await this.backgroundWindow.minimize(request.args?.language === 'en');
          reply = '{"ok":true,"value":null}';
          break;
        case 'window_toggle_maximize':
          await toggleMaximize(await window.getLastWindow(this.context));
          reply = '{"ok":true,"value":null}';
          break;
        case 'exit_app':
          await this.exit();
          reply = '{"ok":true,"value":null}';
          break;
        case 'clipboard_write':
          const text = request.args?.text ?? '';
          await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text));
          reply = '{"ok":true,"value":null}';
          break;
        case 'clipboard_read': {
          if (!await this.ensurePasteboard().catch(() => false)) {
            reply = '{"ok":false,"error":{"code":"clipboard_denied","message":"没有剪贴板读取权限，请在系统设置中允许"}}';
            break;
          }
          const clip = await pasteboard.getSystemPasteboard().getData();
          reply = this.success(clip.getPrimaryText() ?? '');
          break;
        }
        case 'open_external':
          const url = request.args?.url?.trim() ?? '';
          if (!(url.startsWith('https://') || url.startsWith('http://'))) {
            reply = '{"ok":false,"error":{"code":"host","message":"只允许打开 http 或 https 链接"}}';
            break;
          }
          await this.context.openLink(url, { appLinkingOnly: false });
          reply = '{"ok":true,"value":null}';
          break;
        case 'list_local_roots':
        case 'discard_transfer_partial':
          this.service.setLocalRoots(JSON.stringify(await this.localRoots(false)));
          reply = await this.service.request(payload);
          break;
        case 'upload_file':
        case 'upload_dir':
        case 'download_file':
        case 'download_dir':
        case 'compress_path':
        case 'extract_remote':
          TransferActivity.begin();
          try {
            this.service.setLocalRoots(JSON.stringify(await this.localRoots(false)));
            reply = await this.service.request(payload);
          } finally {
            TransferActivity.end();
          }
          break;
        case 'prune_drop_copies':
          if (this.dropBusy || this.hasStagedDrop) {
            reply = this.success(null);
            break;
          }
          this.dropCleanup ??= this.service.request(payload);
          try {
            reply = await this.dropCleanup;
          } finally {
            this.dropCleanup = undefined;
          }
          break;
        case 'authorize_local_roots':
          this.service.setLocalRoots(JSON.stringify(await this.localRoots(true)));
          reply = await this.service.request('{"command":"list_local_roots"}');
          break;
        case 'create_terminal_workspace':
          reply = await this.service.request(payload);
          const created = JSON.parse(reply) as StringReply;
          if (created.ok && created.value) {
            const args = '{"workspaceId":' + JSON.stringify(created.value) + '}';
            const error = await this.loadCredentials('{"command":"workspace_credential_ids","args":' + args + '}')
              .catch(() => '{"ok":false,"error":{"code":"secret","message":"无法加载连接凭据"}}');
            if (error) {
              await this.service.request('{"command":"close_terminal_workspace","args":' + args + '}');
              reply = error;
            }
          }
          break;
        case 'save_secret':
        case 'get_secret':
        case 'delete_secret':
          reply = await this.credential(request);
          break;
        case 'save_terminal_log':
          reply = await this.saveText(request.args?.text ?? '', 'farink-terminal.txt');
          break;
        case 'export_config':
          reply = await this.exportConfig(payload);
          break;
        case 'select_config':
          reply = await this.selectConfig();
          break;
        case 'import_private_key':
          reply = await this.importPrivateKey();
          break;
        case 'test_connection':
        case 'probe_jump_chain':
        case 'start_tunnel':
        case 'manage_public_key': {
          const lookup: HostRequest = { command: 'connection_credential_ids', args: request.args };
          const error = await this.loadCredentials(JSON.stringify(lookup));
          reply = error ?? await this.service.request(payload);
          break;
        }
        default:
          reply = await this.service.request(payload);
      }
    } catch (error) {
      reply = '{"ok":false,"error":{"code":"host","message":"鸿蒙宿主请求失败"}}';
    }
    if (!this.active) return;
    if (retain) this.completed.set(id, reply);
    await this.deliver(id, reply);
  }

  private async deliver(id: number, reply: string): Promise<void> {
    try {
      const result = await this.controller.runJavaScript(
        `window.farinkNativeReply?.(${id}, JSON.parse(${JSON.stringify(reply)}))`);
      if (result === 'true') this.completed.delete(id);
    } catch (error) {
      // ArkWeb may suspend between completion and delivery. Only replay the result.
    }
  }

  private async loadCredentials(payload: string): Promise<string | undefined> {
    const encoded = await this.service.request(payload);
    const ids = JSON.parse(encoded) as CredentialIdsReply;
    if (!ids.ok) return encoded;
    if (!ids.value) throw new Error('Missing credential IDs');
    for (const id of ids.value) {
      const result = await this.credential({ command: 'get_secret', args: { connectionId: id } });
      if (!(JSON.parse(result) as StringReply).ok) return result;
    }
    return undefined;
  }

  private success(value: string | null): string {
    return '{"ok":true,"value":' + JSON.stringify(value) + '}';
  }

  private pasteboardPrompt?: Promise<boolean>;
  private pasteboardDeclined: boolean = false;

  private async ensurePasteboard(): Promise<boolean> {
    const permission: Permissions = 'ohos.permission.READ_PASTEBOARD';
    const manager = abilityAccessCtrl.createAtManager();
    const token = this.context.applicationInfo.accessTokenId;
    try {
      if (manager.checkAccessTokenSync(token, permission) === 0) {
        this.pasteboardDeclined = false;
        return true;
      }
    } catch (error) {
      return false;
    }
    if (this.pasteboardDeclined) return false;
    if (!this.pasteboardPrompt) {
      this.pasteboardPrompt = this.promptForPasteboard(permission)
        .finally(() => { this.pasteboardPrompt = undefined; });
    }
    return this.pasteboardPrompt;
  }

  private async promptForPasteboard(permission: Permissions): Promise<boolean> {
    try {
      const result = await abilityAccessCtrl.createAtManager().requestPermissionsFromUser(this.context, [permission]);
      this.pasteboardDeclined = result.authResults[0] !== 0;
    } catch (error) {
      this.pasteboardDeclined = true;
    }
    return !this.pasteboardDeclined;
  }

  private async localRoots(prompt: boolean): Promise<LocalRoot[]> {
    if (!canIUse('SystemCapability.FileManagement.File.Environment.FolderObtain')) return [];
    const permissions: Permissions[] = [
      'ohos.permission.READ_WRITE_DOWNLOAD_DIRECTORY',
      'ohos.permission.READ_WRITE_DOCUMENTS_DIRECTORY',
      'ohos.permission.READ_WRITE_DESKTOP_DIRECTORY'
    ];
    const manager = abilityAccessCtrl.createAtManager();
    const token = this.context.applicationInfo.accessTokenId;
    if (prompt) {
      try {
        const missing: Permissions[] = [];
        for (const permission of permissions) {
          if (manager.checkAccessTokenSync(token, permission) !== 0) missing.push(permission);
        }
        if (missing.length > 0) await manager.requestPermissionsFromUser(this.context, missing);
      } catch (error) {
        // Keep already granted folders available if the prompt fails.
        console.warn('Farink folder permissions unavailable');
      }
    }
    const roots: LocalRoot[] = [];
    for (let index = 0; index < permissions.length; index++) {
      try {
        if (manager.checkAccessTokenSync(token, permissions[index]) !== 0) continue;
        if (index === 0) roots.push({ name: '下载', path: Environment.getUserDownloadDir(), kind: 'downloads' });
        else if (index === 1) roots.push({ name: '文档', path: Environment.getUserDocumentDir(), kind: 'documents' });
        else roots.push({ name: '桌面', path: Environment.getUserDesktopDir(), kind: 'desktop' });
      } catch (error) {
        // Some public folders are unavailable on device images without a user profile.
      }
    }
    return roots;
  }

  private async credential(request: HostRequest): Promise<string> {
    const encoder = new util.TextEncoder();
    const attributes: asset.AssetMap = new Map();
    const id = request.args?.connectionId ?? '';
    if (id.length === 0) return this.success(null);
    attributes.set(asset.Tag.ALIAS, encoder.encodeInto('farink:' + id));
    try {
      if (request.command === 'save_secret') {
        attributes.set(asset.Tag.SECRET, encoder.encodeInto(request.args?.secret ?? ''));
        attributes.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
        await asset.add(attributes);
        this.service.setCredential(id, request.args?.secret ?? '');
      } else if (request.command === 'delete_secret') {
        this.service.setCredential(id, null);
        await asset.remove(attributes);
      } else {
        attributes.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
        const rows = await asset.query(attributes);
        const secret = rows[0]?.get(asset.Tag.SECRET) as Uint8Array | undefined;
        const value = secret ? util.TextDecoder.create('utf-8').decodeToString(secret) : null;
        this.service.setCredential(id, value);
        return this.success(value);
      }
    } catch (error) {
      if (request.command === 'get_secret') this.service.setCredential(id, null);
      if ((error as BusinessError).code !== asset.ErrorCode.NOT_FOUND || request.command === 'save_secret') {
        return '{"ok":false,"error":{"code":"secret","message":"无法访问鸿蒙系统凭据存储"}}';
      }
    }
    return this.success(null);
  }

  private async exportConfig(payload: string): Promise<string> {
    const encoded = await this.service.request(payload);
    const reply = JSON.parse(encoded) as StringReply;
    if (!reply.ok || typeof reply.value !== 'string') return encoded;
    return this.saveText(reply.value, 'farink-backup.json');
  }

  private async saveText(content: string, fileName: string): Promise<string> {
    try {
      const data = new util.TextEncoder().encodeInto(content);
      if (data.byteLength > 8 * 1024 * 1024) {
        return '{"ok":false,"error":{"code":"local","message":"文件超过 8 MB，无法导出"}}';
      }
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [fileName];
      const paths = await new picker.DocumentViewPicker(this.context).save(options);
      if (paths.length === 0) return this.success(null);
      const file = await fileIo.open(paths[0], fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        let offset = 0;
        while (offset < data.byteLength) {
          const block = data.slice(offset, offset + 64 * 1024);
          const written = await fileIo.write(file.fd, block.buffer);
          if (written <= 0 || written > block.byteLength) throw new Error('Incomplete write');
          offset += written;
        }
        await fileIo.fsync(file.fd);
        if ((await fileIo.stat(file.fd)).size !== data.byteLength) throw new Error('Size mismatch');
      } catch (error) {
        return '{"ok":false,"error":{"code":"local","message":"文件未完整写入，请检查可用空间并重新导出"}}';
      } finally {
        await fileIo.close(file);
      }
      return this.success('文件管理器所选位置');
    } catch (error) {
      return '{"ok":false,"error":{"code":"local","message":"文件保存失败，请检查目录权限和可用空间"}}';
    }
  }

  private async selectConfig(): Promise<string> {
    try {
      const options = new picker.DocumentSelectOptions();
      options.maxSelectNumber = 1;
      options.fileSuffixFilters = ['JSON|.json'];
      const paths = await new picker.DocumentViewPicker(this.context).select(options);
      if (paths.length === 0) return this.success(null);
      const file = await fileIo.open(paths[0], fileIo.OpenMode.READ_ONLY);
      try {
        const size = (await fileIo.stat(file.fd)).size;
        if (size > 8 * 1024 * 1024) {
          return '{"ok":false,"error":{"code":"local","message":"备份文件超过 8 MB"}}';
        }
        return this.success(await this.readTextFromFile(file.fd, size));
      } finally {
        await fileIo.close(file);
      }
    } catch (error) {
      return '{"ok":false,"error":{"code":"local","message":"无法读取备份文件，请检查文件权限和内容"}}';
    }
  }

  private async importPrivateKey(): Promise<string> {
    try {
      const options = new picker.DocumentSelectOptions();
      options.maxSelectNumber = 1;
      const paths = await new picker.DocumentViewPicker(this.context).select(options);
      if (paths.length === 0) return this.success(null);
      const file = await fileIo.open(paths[0], fileIo.OpenMode.READ_ONLY);
      try {
        const size = (await fileIo.stat(file.fd)).size;
        if (size < 1 || size > 128 * 1024) {
          return '{"ok":false,"error":{"code":"local","message":"请选择有效的 SSH 私钥文件"}}';
        }
        const content = await this.readTextFromFile(file.fd, size);
        const request: ImportedKeyRequest = { command: 'import_private_key', args: { name: file.name, content: content } };
        return await this.service.request(JSON.stringify(request));
      } finally {
        await fileIo.close(file);
      }
    } catch (error) {
      return '{"ok":false,"error":{"code":"local","message":"无法导入私钥，请检查文件权限和内容"}}';
    }
  }

  private async readTextFromFile(fd: number, size: number): Promise<string> {
    try {
      const data = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const block = new ArrayBuffer(Math.min(64 * 1024, size - offset));
        const read = await fileIo.read(fd, block);
        if (read <= 0) throw new Error('文件在读取期间发生变化');
        data.set(new Uint8Array(block, 0, read), offset);
        offset += read;
      }
      return util.TextDecoder.create('utf-8').decodeToString(data);
    } catch (error) {
      throw new Error('文件读取失败');
    }
  }

  dispose(): void {
    this.active = false;
    this.completed.clear();
    this.backgroundWindow.dispose();
    this.service.request('{"command":"shutdown"}').catch(() => {});
  }
}

function resourceResponse(url: string, resources: resourceManager.ResourceManager): WebResourceResponse {
  const response = new WebResourceResponse();
  const path = url.startsWith(`${ORIGIN}/`) ? url.substring(ORIGIN.length + 1).split(/[?#]/)[0] : '';
  if (path !== 'index.html' && !/^assets\/[A-Za-z0-9_.-]+$/.test(path)) {
    response.setResponseCode(404);
    response.setReasonMessage('Not Found');
    response.setResponseData('Not Found');
    return response;
  }

  try {
    const data = resources.getRawFileContentSync(`web/${path}`);
    response.setResponseData(data.slice().buffer);
    response.setResponseCode(200);
    response.setReasonMessage('OK');
    if (path === 'index.html') {
      response.setResponseMimeType('text/html');
      response.setResponseEncoding('utf-8');
      response.setResponseHeader([
        { headerKey: 'Content-Security-Policy', headerValue: CSP },
        { headerKey: 'Cache-Control', headerValue: 'no-store' }
      ]);
    } else if (path.endsWith('.js')) {
      response.setResponseMimeType('application/javascript');
    } else if (path.endsWith('.css')) {
      response.setResponseMimeType('text/css');
    } else if (path.endsWith('.svg')) {
      response.setResponseMimeType('image/svg+xml');
    } else if (path.endsWith('.ttf')) {
      response.setResponseMimeType('font/ttf');
    } else if (path.endsWith('.woff')) {
      response.setResponseMimeType('font/woff');
    } else if (path.endsWith('.woff2')) {
      response.setResponseMimeType('font/woff2');
    } else {
      response.setResponseMimeType('application/octet-stream');
    }
  } catch (error) {
    response.setResponseCode(404);
    response.setReasonMessage('Not Found');
    response.setResponseData('Farink web assets are missing. Run npm run harmonyos:prepare.');
  }
  return response;
}

@Entry
@Component
struct Index {
  @StorageLink('farinkCustomTitleBar') @Watch('updateWindowState') private customTitleBar: boolean = false;
  @StorageLink('farinkPage') @Watch('openPage') private requestedPage: string = '';
  @StorageProp('farinkForeground') @Watch('onForeground') private foregroundTick: number = 0;
  private controller: webview.WebviewController = new webview.WebviewController();
  private context?: common.UIAbilityContext;
  private bridge?: TerminalBridge;
  private mainWindow?: window.Window;
  private pageReady: boolean = false;
  private dragX: number = 0;
  private dragY: number = 0;
  private dragPending: boolean = false;
  private readonly onWindowStatus = (): void => { this.updateWindowState(); };
  private readonly onWindowClose = async (): Promise<boolean> => {
    if (!this.pageReady || !this.bridge?.asksBeforeClosing()) return false;
    try {
      await this.controller.runJavaScript("window.dispatchEvent(new Event('farink-window-close'))");
    } catch (error) {
      // A page that cannot be reached leaves the window free to close.
      console.warn('Farink window close: ' + (error as Error).message);
      return false;
    }
    return true;
  };

  aboutToAppear(): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.context = context;
    this.bridge = new TerminalBridge(context, this.controller);
    window.getLastWindow(context).then((mainWindow: window.Window) => {
      if (!this.bridge) return;
      this.mainWindow = mainWindow;
      mainWindow.on('windowStatusChange', this.onWindowStatus);
      this.updateWindowState();
      mainWindow.on('windowWillClose', this.onWindowClose);
    }).catch((error: Error) => console.warn('Farink window: ' + error.message));
  }

  aboutToDisappear(): void {
    this.bridge?.dispose();
    this.bridge = undefined;
    this.pageReady = false;
    try {
      this.mainWindow?.off('windowStatusChange', this.onWindowStatus);
      this.mainWindow?.off('windowWillClose', this.onWindowClose);
    } catch (error) {
      console.warn('Farink window cleanup: ' + (error as Error).message);
    }
    this.mainWindow = undefined;
    try {
      this.controller.deleteJavaScriptRegister(PROXY);
    } catch (error) {
      // ArkWeb can release the controller before this callback.
    }
  }

  private updateWindowState(): void {
    if (!this.pageReady || !this.mainWindow) return;
    try {
      const maximized = isMaximized(this.mainWindow);
      this.controller.runJavaScript(
        `window.dispatchEvent(new CustomEvent('farink-window-state',{detail:{custom:${this.customTitleBar},maximized:${maximized}}}))`
      ).catch(() => {});
    } catch (error) {
      console.warn('Farink window state: ' + (error as Error).message);
    }
  }

  private openPage(): void {
    const page = this.requestedPage;
    if (!this.pageReady || (page !== 'overview' && page !== 'settings' && page !== 'connections' && page !== 'transfers')) return;
    this.requestedPage = '';
    try {
      this.controller.runJavaScript(
        "window.farinkPage='" + page + "';window.dispatchEvent(new Event('farink-open-page'))"
      ).catch(() => { console.warn('Farink page unavailable'); });
    } catch (error) {
      console.warn('Farink navigation: ' + (error as Error).message);
    }
  }

  private onForeground(): void {
    if (!this.pageReady) return;
    this.bridge?.notifyResume();
  }

  private dragWindow(event: TouchEvent): void {
    const touch = event.touches[0];
    if (event.type === TouchType.Down && touch) {
      this.dragX = touch.displayX;
      this.dragY = touch.displayY;
      this.dragPending = true;
    } else if (event.type === TouchType.Move && touch && this.dragPending &&
      Math.hypot(touch.displayX - this.dragX, touch.displayY - this.dragY) > 4) {
      this.dragPending = false;
      this.mainWindow?.startMoving().catch(() => {});
    } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
      this.dragPending = false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Web({ src: PAGE, controller: this.controller })
        .width('100%')
        .height('100%')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(false)
        .multiWindowAccess(false)
        .onAreaChange((_oldArea: Area, area: Area) => {
          this.bridge?.setWebOrigin(Number(area.globalPosition.x), Number(area.globalPosition.y));
        })
        .onDragEnter((event: DragEvent) => { this.bridge?.fileDrag('enter', event); })
        .onDragMove((event: DragEvent) => { this.bridge?.fileDrag('over', event); })
        .onDragLeave((event: DragEvent) => { this.bridge?.fileDrag('leave', event); })
        .onDrop((event: DragEvent) => { this.bridge?.dropFiles(event); })
        .javaScriptProxy({
          object: this.bridge!,
          name: PROXY,
          methodList: ['request'],
          controller: this.controller,
          asyncMethodList: [],
          permission: PERMISSION
        })
        .onLoadIntercept((event) => {
          if (!event) return true;
          const url = event.data.getRequestUrl();
          return url !== PAGE && !url.startsWith(`${PAGE}#`);
        })
        .onInterceptRequest((event) => resourceResponse(event?.request.getRequestUrl() ?? '', this.context!.resourceManager))
        .onPageEnd(() => {
          this.pageReady = true;
          this.openPage();
          this.updateWindowState();
        })
      if (this.customTitleBar) {
        // Match the web title bar's brand margin and its five 44px buttons.
        Row() {
          Blank().width(110).hitTestBehavior(HitTestMode.None)
          Row().id('farink-title-drag').layoutWeight(1).height('100%')
            .onTouch((event: TouchEvent) => this.dragWindow(event))
            .gesture(TapGesture({ count: 2 }).onAction(() => {
              if (this.mainWindow) {
                toggleMaximize(this.mainWindow).catch((error: Error) =>
                  console.warn('Farink window: ' + error.message));
              }
            }))
          Blank().width(220).hitTestBehavior(HitTestMode.None)
        }.width('100%').height(40).hitTestBehavior(HitTestMode.Transparent)
      }
    }
    .width('100%')
    .height('100%')
  }
}
