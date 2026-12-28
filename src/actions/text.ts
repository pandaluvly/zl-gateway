/** Tên nhóm, tên người, tên key do người khác đặt: bỏ xuống dòng, ký tự điều khiển và ký tự trống (trừ FE0F của emoji) để không giả được một dòng của tin xác nhận. */
export const oneLine = (value: string, max = 100): string => {
  const clean = value.replace(/(?:(?!\uFE0F)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\s])+/gu, " ").trim();
  return [...clean].length > max ? `${[...clean].slice(0, max - 1).join("")}…` : clean;
};

const two = (value: number): string => String(value).padStart(2, "0");
/** Giờ Việt Nam: 14:05, 24/12/2026. */
export const vietnamTime = (iso: string): string => {
  const at = new Date(Date.parse(iso) + 7 * 3_600_000);
  return `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}, ${two(at.getUTCDate())}/${two(at.getUTCMonth() + 1)}/${at.getUTCFullYear()}`;
};
