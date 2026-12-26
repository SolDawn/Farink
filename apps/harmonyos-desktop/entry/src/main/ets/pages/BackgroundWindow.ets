import { common } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { statusBarManager } from '@kit.DeskTopExtensionKit';
import { image } from '@kit.ImageKit';

export class BackgroundWindow {
  private registered: boolean = false;
  private english: boolean = false;
  private readonly context: common.UIAbilityContext;
  private readonly onIconClick = (): void => {
    this.context.startAbility({ bundleName: this.context.abilityInfo.bundleName, abilityName: 'EntryAbility' })
      .catch((error: Error) => console.warn('Farink status bar restore: ' + error.message));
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
    await (await window.getLastWindow(this.context)).minimize();
  }

  private async loadIcon(color: string): Promise<image.PixelMap> {
    const data = this.context.resourceManager.getRawFileContentSync(`web/assets/status-${color}.svg`);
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
        statusBarGroupMenu: [[{ title: this.english ? 'Show Farink' : '显示 Farink', menuAction: { abilityName: 'EntryAbility' } }]]
      };
      await new Promise<void>((resolve, reject) => {
        statusBarManager.addToStatusBar(this.context, item, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      this.registered = true;
      statusBarManager.on('statusBarIconClick', this.onIconClick);
      console.info('Farink status bar registered');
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
      statusBarManager.removeFromStatusBar(this.context);
    } catch (error) {
      console.warn('Farink status bar cleanup: ' + (error as Error).message);
    }
  }
}
