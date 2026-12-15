-- Ochiq parollar o'chiriladi: endi faqat bcrypt hash saqlanadi, admin parolni ko'rmaydi.
-- Ustunning o'zi qoladi (deploy paytida eski API unga murojaat qiladi), keyingi relizda o'chiriladi.
UPDATE "users" SET "plain_password" = NULL WHERE "plain_password" IS NOT NULL;
