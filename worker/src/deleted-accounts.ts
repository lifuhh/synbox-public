// Whether the account with this id was deleted (migrations/0035_deleted_accounts.sql keeps the ids). Asked by a signed-out
// device about the account whose things it still holds. An id nobody ever had and one still in use get the same no; an
// account put back under its id is not deleted
export const isAccountDeleted = async (db: D1Database, userId: string) =>
  (await db
    .prepare(
      `select 1 from "deletedAccount" where "userId" = ?1
       and not exists (select 1 from "user" where "id" = ?1)`
    )
    .bind(userId)
    .first()) !== null
