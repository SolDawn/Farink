import { common } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { statusBarManager } from '@kit.DeskTopExtensionKit';
import { emitter } from '@kit.BasicServicesKit';
import { image } from '@kit.ImageKit';

export class BackgroundWindow {
  private registered: boolean = false;
  private english: boolean = false;
  private readonly context: common.UIAbilityContext;
  private readonly onIconClick = (): void => {
    this.context.startAbility({ bundleName: this.context.abilityInfo.bundleName, abilityName: 'EntryAbility' })
      .catch((error: Error) => console.warn('Farink status bar restore: ' + error.message));
  };

  private readonly onMenuClick = (event: emitter.EventData): void => {
    const page = event.data?.['menuCode'] as string | undefined;
    if (page === 'overview' || page === 'connections' || page === 'settings' || page === 'transfers') {
      AppStorage.setOrCreate('farinkPage', page);
      this.onIconClick();
    }
  };

  constructor(context: common.UIAbilityContext) {
    this.context = context;
  }

  async minimize(english: boolean): Promise<void> {
    if (this.registered && this.english !== english) this.dispose();
    this.english = english;
    if (canIUse('SystemCapability.PCService.StatusBarManager') && !this.registered) {
      try {
        await this.registerStatusIcon();
      } catch (error) {
        console.warn('Farink status bar: ' + (error as Error).message);
      }
    }
    // Retain the Dock entry so the window is recoverable on every desktop image.
    try {
      await (await window.getLastWindow(this.context)).minimize();
    } catch (error) {
      throw new Error('Cannot minimize Farink: ' + (error as Error).message);
    }
  }

  private async loadIcon(color: string): Promise<image.PixelMap> {
    let data: Uint8Array;
    try {
      data = this.context.resourceManager.getRawFileContentSync(`web/assets/status-${color}.svg`);
    } catch (error) {
      throw new Error('Missing status icon: ' + color);
    }
    const source = image.createImageSource(data.slice().buffer);
    try {
      return await source.createPixelMap({ desiredSize: { width: 24, height: 24 } });
    } finally {
      await source.release();
    }
  }

  private async registerStatusIcon(): Promise<void> {
    const white = await this.loadIcon('white');
    let black: image.PixelMap | undefined;
    try {
      black = await this.loadIcon('black');
      const item: statusBarManager.StatusBarItem = {
        icons: { white, black },
        quickOperation: { title: 'Farink', height: 1, abilityName: '' },
        // HarmonyOS adds the Quit item itself.
        statusBarGroupMenu: [[
          { title: this.english ? 'Show Farink' : '显示 Farink', menuAction: { abilityName: 'EntryAbility' } },
          { title: this.english ? 'Connections' : '连接列表',
            menuAction: { abilityName: 'EntryAbility', notifyOnly: true, menuCode: 'connections' } },
          { title: this.english ? 'Monitor overview' : '监控总览',
            menuAction: { abilityName: 'EntryAbility', notifyOnly: true, menuCode: 'overview' } },
          { title: this.english ? 'Transfers' : '传输队列',
            menuAction: { abilityName: 'EntryAbility', notifyOnly: true, menuCode: 'transfers' } },
          { title: this.english ? 'Settings' : '设置',
            menuAction: { abilityName: 'EntryAbility', notifyOnly: true, menuCode: 'settings' } }
        ]]
      };
      await new Promise<void>((resolve, reject) => {
        statusBarManager.addToStatusBar(this.context, item, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      this.registered = true;
      statusBarManager.on('statusBarIconClick', this.onIconClick);
      statusBarManager.on('rightMenuClick', this.onMenuClick);
    } finally {
      await white.release();
      await black?.release();
    }
  }

  dispose(): void {
    if (!this.registered) return;
    this.registered = false;
    try {
      statusBarManager.off('statusBarIconClick', this.onIconClick);
      statusBarManager.off('rightMenuClick', this.onMenuClick);
      statusBarManager.removeFromStatusBar(this.context);
    } catch (error) {
      console.warn('Farink status bar cleanup: ' + (error as Error).message);
    }
  }
}
