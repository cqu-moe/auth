CREATE TRIGGER invalidate_reset_on_email_change AFTER UPDATE OF email ON user
WHEN OLD.email IS NOT NEW.email
BEGIN
  DELETE FROM verification
    WHERE (identifier GLOB 'reset-password:*' AND value = OLD.id)
       OR (identifier GLOB 'password-reset-authorization:*' AND instr(value, OLD.id || ':') = 1);
END;
