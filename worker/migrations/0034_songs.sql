-- The songs: one row of facts and one of lyrics each, keyed by the song's row id (src/library-songs.ts › lyricsRowIds).
-- Every lyrics column but the last two is a JSON array in a string, index-aligned by line. Dates are ISO in UTC with
-- milliseconds, so they sort as times. The backend writes both through src/store.ts; the files beside them are in R2
create table "song_info" (
  "id" text not null primary key,
  "title" text not null,
  "author" text not null,
  "thumbnailUrl" text not null,
  "songTitle" text,
  "songArtist" text,
  "createdAt" text not null,
  "updatedAt" text not null
);

create index "song_info_updatedAt_idx" on "song_info" ("updatedAt", "id");

create index "song_info_createdAt_idx" on "song_info" ("createdAt", "id");

create table "lyrics" (
  "id" text not null primary key,
  "full_lyrics" text,
  "plain_lyrics" text,
  "romaji" text,
  "eng_translation" text,
  "chi_translation" text,
  "labelled_full_lyrics" text,
  "active_version" integer,
  "visit_count" integer,
  "createdAt" text not null,
  "updatedAt" text not null
);

create index "lyrics_updatedAt_idx" on "lyrics" ("updatedAt", "id");

create index "lyrics_createdAt_idx" on "lyrics" ("createdAt", "id");

-- Every poll of a running song read the whole table twice (src/quota.ts › expireStalled, accountGenerations)
create index "generation_active_idx" on "generation" ("userId") where "status" in ('reserved', 'running');

create index "generation_userId_finishedAt_idx" on "generation" ("userId", "finishedAt");
