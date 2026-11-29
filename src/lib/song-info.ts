import { z } from 'zod'

import { API } from '@/lib/lyrics-api'
import type { CurrentPlayingInfo } from '@/types'

const songInfoSchema = z.object({
  // When the song was added to Synbox
  addedAt: z.string(),
  author: z.string(),
  // The song's own name and artist, from the lyrics pipeline's metadata step; missing on songs it has not named
  songArtist: z.string().nullable(),
  songTitle: z.string().nullable(),
  thumbnailUrl: z.string(),
  title: z.string(),
  videoId: z.string(),
})
const songInfosSchema = z.object({ songs: z.array(songInfoSchema) })

// Only the headers a simple request may carry, so the browser sends no preflight first
const fetchSongInfos = async (videoIds: string[]) => {
  const ids = videoIds.map(encodeURIComponent).join(',')
  const response = await fetch(`${API}/api/song-info?ids=${ids}`, {
    credentials: 'omit',
  })
  if (!response.ok) {
    throw new Error(`Song info failed with status ${response.status}`)
  }
  return songInfosSchema.parse(await response.json()).songs
}

const orElse = (value: string | null, fallback: string) => {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? fallback : trimmed
}

// Throws for a video that is not in the library, which sends useGetYoutubeVideoInfo to YouTube
export const getSongInfoBySongId = async (
  songId: string
): Promise<CurrentPlayingInfo> => {
  const [info] = await fetchSongInfos([songId])
  if (info === undefined) {
    throw new Error('No song info')
  }
  // 月の温度 by JELEE rather than the video's "JELEE『月の温度』Music Video" by its channel
  return {
    addedAt: info.addedAt,
    author: orElse(info.songArtist, info.author),
    thumbnailUrl: info.thumbnailUrl,
    title: orElse(info.songTitle, info.title),
    videoId: songId,
  }
}

export interface GallerySong {
  videoId: string
  title: string
  author: string
  thumbnailUrl: string
}

// The cards for one stretch of the gallery; a song without its info is left out
export const getGallerySongs = async (
  videoIds: string[]
): Promise<GallerySong[]> => {
  if (videoIds.length === 0) {
    return []
  }
  const songs = await fetchSongInfos(videoIds)
  return songs.map(({ author, thumbnailUrl, title, videoId }) => ({
    author,
    thumbnailUrl,
    title,
    videoId,
  }))
}
