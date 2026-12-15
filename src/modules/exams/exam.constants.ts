/** Yakuniy (RANDOM) imtihonda tanlash mumkin bo'lgan savollar soni */
export const EXAM_QUESTION_COUNTS = [20, 40, 50, 100] as const;

export type ExamQuestionCount = (typeof EXAM_QUESTION_COUNTS)[number];

export const DEFAULT_RANDOM_QUESTION_COUNT: ExamQuestionCount = 20;

/** Takrorlanmaslik uchun ko'rib chiqiladigan oxirgi RANDOM imtihonlar soni */
export const RANDOM_HISTORY_LIMIT = 200;
