import { z } from 'zod';

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/**
 * The one list of platform settings: names, types and limits. The settings page, the API validation and the tests all
 * read from here. Money is integer kobo, the percentage fee is basis points (500 = 5.00 %), durations say their unit.
 * Adding a setting = add it here and in a new SQL file that seeds its default (tests/settings.db.test.ts checks they match).
 */
export const settingsShape = {
  // publishing
  approvalRequiredProducts: z.boolean(),
  approvalRequiredLodges: z.boolean(),
  uploadPaymentEnabled: z.boolean(),
  uploadPaymentAmountKobo: int(0, 100_000_000),
  // fees (Stage 5 snapshots them on each order, Stage 6 turns them into ledger entries)
  feePercentBps: int(0, 5000),
  feeFlatKobo: int(0, 10_000_000),
  // delivery: one flat fee per seller order, charged when the buyer picks delivery (pickup is free). Goes to the seller. 0 = free delivery.
  shippingFeeKobo: int(0, 100_000_000),
  // wallet and payouts (Stage 6)
  holdPeriodDays: int(0, 90),
  minWithdrawalKobo: int(100, 1_000_000_000),
  payoutFeePayer: z.enum(['platform', 'seller']),
  payoutApproval: z.enum(['automatic', 'manual']),
  pinLockoutMinutes: int(1, 1440),
  // inventory and listings (Stages 5 and 8)
  reservationMinutes: int(1, 120),
  lodgeAutoReleaseDays: int(1, 60),
  listingExpiryDays: int(1, 365),
  // refunds (Stage 5)
  refundWindowDays: int(1, 60),
  refundSellerResponseDays: int(1, 30),
  // orders: days a delivered order waits for the buyer to confirm or raise a problem before it is confirmed for them
  orderAutoConfirmDays: int(1, 60),
  // reviews: hours after posting that a buyer can still edit their review (0 turns editing off)
  reviewEditWindowHours: int(0, 720),
  // verification, roommates (Stage 9)
  kycRequiredSellers: z.boolean(),
  kycPurgeDays: int(1, 365),
  roommateExpiryDays: int(7, 60),
  approvalRequiredRoommates: z.boolean(),
};

export const settingsSchema = z.object(settingsShape);
export type PlatformSettings = z.infer<typeof settingsSchema>;
export type SettingField = keyof PlatformSettings;

export const SETTING_DEFAULTS: PlatformSettings = {
  approvalRequiredProducts: false,
  approvalRequiredLodges: false,
  uploadPaymentEnabled: false,
  uploadPaymentAmountKobo: 50_000,
  feePercentBps: 500,
  feeFlatKobo: 0,
  shippingFeeKobo: 0,
  holdPeriodDays: 3,
  minWithdrawalKobo: 100_000,
  payoutFeePayer: 'seller',
  payoutApproval: 'manual',
  pinLockoutMinutes: 60,
  reservationMinutes: 15,
  lodgeAutoReleaseDays: 7,
  listingExpiryDays: 30,
  refundWindowDays: 7,
  refundSellerResponseDays: 3,
  orderAutoConfirmDays: 7,
  reviewEditWindowHours: 48,
  kycRequiredSellers: true,
  kycPurgeDays: 30,
  roommateExpiryDays: 14,
  approvalRequiredRoommates: false,
};

export const SETTING_FIELDS = Object.keys(settingsShape) as SettingField[];

/** `holdPeriodDays` is stored under the key `hold_period_days`. */
export const settingKey = (field: SettingField): string => field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
export const fieldOfKey = (key: string): SettingField | undefined => SETTING_FIELDS.find((f) => settingKey(f) === key);

/** What the publishing fee needs to be before it can be switched on (Paystack rejects tiny amounts). */
export const MIN_UPLOAD_FEE_KOBO = 10_000;

/** The few settings every signed-in or anonymous caller may see (the seller publish flow reads them). */
export const PUBLIC_FIELDS = ['approvalRequiredProducts', 'approvalRequiredLodges', 'uploadPaymentEnabled', 'uploadPaymentAmountKobo'] as const satisfies readonly SettingField[];
export type PublicSettings = Pick<PlatformSettings, (typeof PUBLIC_FIELDS)[number]>;
