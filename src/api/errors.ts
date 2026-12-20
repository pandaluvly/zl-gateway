export class ApiError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

// Một câu trả lời duy nhất cho "không tồn tại" và "ngoài phạm vi".
export const notFound = (): ApiError => new ApiError(404, "not_found", "Not found");

export const errorBody = (code: string, message: string) => ({ error: { code, message } });
