import { UIAbility, Want, wantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { TransferActivity } from '../TransferActivity';

const DOMAIN = 0x0000;
const TAG = 'Farink';

export default class EntryAbility extends UIAbility {
  private backgroundRunning = false;
  private wantsBackgroundTask = false;
  private backgroundOperation: Promise<void> = Promise.resolve();

  onCreate(want: Want): void {
    this.onNewWant(want);
  }

  onNewWant(want: Want): void {
    const action = want.parameters?.farinkPage;
    if (action === 'overview' || action === 'connections' || action === 'transfers' || action === 'settings') {
      AppStorage.setOrCreate('farinkPage', action);
    }
  }

  onForeground(): void {
    TransferActivity.onChange = undefined;
    AppStorage.setOrCreate('farinkForeground', Date.now());
    this.updateBackgroundTask(false);
  }

  onBackground(): void {
    TransferActivity.onChange = (active: boolean): void => {
      this.updateBackgroundTask(active);
    };
    this.updateBackgroundTask(TransferActivity.active);
  }

  onDestroy(): Promise<void> {
    TransferActivity.onChange = undefined;
    return this.updateBackgroundTask(false);
  }

  private updateBackgroundTask(wanted: boolean): Promise<void> {
    this.wantsBackgroundTask = wanted;
    this.backgroundOperation = this.backgroundOperation.then(async () => {
      if (this.wantsBackgroundTask === this.backgroundRunning) return;
      try {
        if (this.wantsBackgroundTask) {
          const agent = await wantAgent.getWantAgent({
            wants: [{ bundleName: this.context.abilityInfo.bundleName, abilityName: 'EntryAbility' }],
            operationType: wantAgent.OperationType.START_ABILITY,
            requestCode: 0,
            wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
          });
          if (!this.wantsBackgroundTask) return;
          await backgroundTaskManager.startBackgroundRunning(
            this.context,
            backgroundTaskManager.BackgroundMode.DATA_TRANSFER,
            agent
          );
          this.backgroundRunning = true;
        } else {
          await backgroundTaskManager.stopBackgroundRunning(this.context);
          this.backgroundRunning = false;
        }
      } catch (error) {
        hilog.warn(DOMAIN, TAG, 'Background task update failed: %{public}s', (error as BusinessError).message);
      }
    });
    return this.backgroundOperation;
  }

  async onWindowStageCreate(windowStage: window.WindowStage): Promise<void> {
    try {
      try {
        await windowStage.setWindowRectAutoSave(true);
      } catch (error) {
        console.warn('Farink window placement: ' + (error as Error).message);
      }
      await windowStage.loadContent('pages/Index');
      const mainWindow = windowStage.getMainWindowSync();
      try {
        mainWindow.setWindowDecorVisible(false);
        mainWindow.setWindowTitleButtonVisible(false, false, false);
        AppStorage.setOrCreate('farinkCustomTitleBar', true);
      } catch (error) {
        try {
          mainWindow.setWindowTitleButtonVisible(true, true, true);
          mainWindow.setWindowDecorVisible(true);
        } catch (restoreError) {
          console.warn('Farink window controls: ' + (restoreError as Error).message);
        }
        console.warn('Farink window title: ' + (error as Error).message);
      }
    } catch (error) {
      console.error('Farink window startup: ' + (error as Error).message);
    }
  }
}
