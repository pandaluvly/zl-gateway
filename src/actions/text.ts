/** Tên nhóm, tên người, tên key do người khác đặt: bỏ xuống dòng và ký tự điều khiển để không giả được một dòng của tin xác nhận. */
export const oneLine = (value: string, max = 100): string => {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return [...clean].length > max ? `${[...clean].slice(0, max - 1).join("")}…` : clean;
};
