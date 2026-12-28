-- The ids of accounts that were deleted, so a device that still holds such an account's things can learn it and clear
-- them (src/deleted-accounts.ts). Written by the database itself, so every way of deleting an account counts
create table "deletedAccount" (
  "userId" text not null primary key,
  "deletedAt" integer not null
);

create trigger "user_deleted" after delete on "user"
begin
  insert or replace into "deletedAccount" ("userId", "deletedAt") values (old."id", unixepoch() * 1000);
end;
