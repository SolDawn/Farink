// A background transfer grant is needed only while at least one job is running.
export class TransferActivity {
  private static count: number = 0;
  static onChange?: (active: boolean) => void;

  static get active(): boolean {
    return TransferActivity.count > 0;
  }

  static begin(): void {
    if (++TransferActivity.count === 1) TransferActivity.onChange?.(true);
  }

  static end(): void {
    if (--TransferActivity.count === 0) TransferActivity.onChange?.(false);
  }
}
