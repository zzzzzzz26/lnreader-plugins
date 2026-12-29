import { CheerioAPI, load as loadCheerio } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { FilterTypes, Filters } from '@libs/filterInputs';
import { NovelStatus } from '@libs/novelStatus';

class NocturneNovels implements Plugin.PluginBase {
  id = 'nocturneNovels';
  name = 'Nocturne Novels';
  icon = 'src/jp/nocturneNovels/icon.png';
  site = 'https://noc.syosetu.com';
  novelPrefix = 'https://novel18.syosetu.com';
  version = '1.0.0';
  headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    // Age gate: content pages 302 to nl.syosetu.com/redirect/ageauth/
    // unless this cookie is present.
    Cookie: 'over18=yes',
  };

  private parseChaptersFromPage(
    loadedCheerio: CheerioAPI,
  ): Plugin.ChapterItem[] {
    const chapters: Plugin.ChapterItem[] = [];

    loadedCheerio('.p-eplist__sublist').each((_, element) => {
      const chapterLink = loadedCheerio(element).find('a');
      const chapterUrl = chapterLink.attr('href');
      const chapterName = chapterLink.text().trim();
      const releaseDate = loadedCheerio(element)
        .find('.p-eplist__update')
        .text()
        .trim()
        .split(' ')[0]
        .replace(/\//g, '-');

      if (chapterUrl) {
        chapters.push({
          name: chapterName,
          releaseTime: releaseDate,
          path: chapterUrl.replace(this.novelPrefix, ''),
        });
      }
    });

    return chapters;
  }

  async popularNovels(
    pageNo: number,
    {
      filters,
      showLatestNovels,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (showLatestNovels) {
      // Latest episodes feed; dedupe to unique novels, keeping feed order.
      const body = await (
        await fetchApi('https://api.syosetu.com/noc_allnovel.Atom', {
          headers: this.headers,
        })
      ).text();

      const novels: Plugin.NovelItem[] = [];
      const seen = new Set<string>();
      const entries = body.match(/<entry>[\s\S]*?<\/entry>/g) || [];
      for (const entry of entries) {
        const linkMatch = entry.match(/<link[^>]*href="([^"]+)"/);
        if (!linkMatch) continue;
        const url = linkMatch[1];
        if (!url.startsWith(this.novelPrefix)) continue;
        // Strip the trailing /N/ episode segment to get the novel path.
        const path = url
          .replace(this.novelPrefix, '')
          .replace(/\/\d+\/?$/, '/');
        if (seen.has(path)) continue;
        seen.add(path);

        let name =
          (entry.match(
            /<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/,
          ) || [])[1] || '';
        name = name
          .replace(/^(連載作品|完結作品)/, '')
          .replace(/\(エピソード\d+\)$/, '')
          .trim();
        const bracket = name.match(/^\[(.*)\]$/);
        if (bracket) {
          // Format: [novel name-episode name]
          const dash = bracket[1].indexOf('-');
          if (dash > 0) name = bracket[1].slice(0, dash);
        }
        novels.push({ name, path });
      }
      return novels;
    }

    // Ranking list is a single page of 300 entries — no pagination.
    const url = `${this.site}/rank/list/type/${filters.ranking.value}_${filters.modifier.value}/`;
    const body = await (await fetchApi(url, { headers: this.headers })).text();
    const loadedCheerio = loadCheerio(body);

    const novels: Plugin.NovelItem[] = [];
    loadedCheerio('.rank_h a.tl').each((_, e) => {
      const href = loadedCheerio(e).attr('href');
      if (!href) return;
      novels.push({
        name: loadedCheerio(e).text().trim(),
        path: href.replace(this.novelPrefix, ''),
      });
    });
    return novels;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    // Novel page has no status box — fetch the info page in parallel for it.
    const ncode = novelPath.replace(/^\//, '').replace(/\/$/, '');
    const [novelResult, infoResult] = await Promise.all([
      fetchApi(this.novelPrefix + novelPath, { headers: this.headers }),
      fetchApi(`${this.novelPrefix}/novelview/infotop/ncode/${ncode}/`, {
        headers: this.headers,
      }),
    ]);
    const body = await novelResult.text();
    const infoBody = await infoResult.text();
    const loadedCheerio = loadCheerio(body);
    const infoCheerio = loadCheerio(infoBody);

    // Status from the info page type badge.
    let status = NovelStatus.Unknown;
    const statusClass =
      infoCheerio('.p-infotop-type__type').attr('class') || '';
    if (statusClass.includes('--serialized')) {
      status = NovelStatus.Ongoing;
    } else if (statusClass.includes('--completed')) {
      status = NovelStatus.Completed;
    }

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: loadedCheerio('.p-novel__title').text(),
      author: loadedCheerio('.p-novel__author')
        .text()
        .replace('作者：', '')
        .trim(),
      status,
      artist: '',
      chapters: [],
      genres: loadedCheerio('meta[property="og:description"]')
        .attr('content')
        ?.split(' ')
        .join(','),
    };

    novel.summary = loadedCheerio('#novel_ex').html() || '';

    const chapters: Plugin.ChapterItem[] = [];
    const lastPageLink = loadedCheerio('.c-pager__item--last').attr('href');

    if (!lastPageLink) {
      chapters.push(...this.parseChaptersFromPage(loadedCheerio));
    } else {
      const lastPageMatch = lastPageLink.match(/\?p=(\d+)/);
      const totalPages = lastPageMatch ? parseInt(lastPageMatch[1]) : 1;

      const pageResults = await Promise.all(
        Array.from({ length: totalPages }, (_, i) =>
          fetchApi(`${this.novelPrefix}${novelPath}?p=${i + 1}`, {
            headers: this.headers,
          }).then(r => r.text()),
        ),
      );
      for (const pageBody of pageResults) {
        chapters.push(...this.parseChaptersFromPage(loadCheerio(pageBody)));
      }
    }

    novel.chapters = chapters;
    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const result = await fetchApi(this.novelPrefix + chapterPath, {
      headers: this.headers,
    });
    const body = await result.text();

    const cheerioQuery = loadCheerio(body);

    const chapterTitle = cheerioQuery('.p-novel__title').html() || '';
    const chapterContent =
      cheerioQuery(
        '.p-novel__body .p-novel__text:not([class*="p-novel__text--"])',
      ).html() || '';

    return `<h1>${chapterTitle}</h1>${chapterContent}`;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const url = `${this.site}/search/search/search.php?word=${encodeURIComponent(
      searchTerm,
    )}&p=${pageNo}`;
    const body = await (await fetchApi(url, { headers: this.headers })).text();
    const cheerioQuery = loadCheerio(body);

    const novels: Plugin.NovelItem[] = [];
    cheerioQuery('.searchkekka_box .novel_h a.tl').each((_, e) => {
      const href = cheerioQuery(e).attr('href');
      if (!href) return;
      novels.push({
        name: cheerioQuery(e).text().trim(),
        path: href.replace(this.novelPrefix, ''),
      });
    });
    return novels;
  }

  resolveUrl(path: string): string {
    return this.novelPrefix + path;
  }

  filters = {
    ranking: {
      type: FilterTypes.Picker,
      label: 'Ranked by',
      options: [
        { label: '日間', value: 'daily' },
        { label: '週間', value: 'weekly' },
        { label: '月間', value: 'monthly' },
        { label: '四半期', value: 'quarter' },
        { label: '年間', value: 'yearly' },
      ],
      value: 'daily',
    },
    modifier: {
      type: FilterTypes.Picker,
      label: 'Modifier',
      options: [
        { label: 'すべて', value: 'total' },
        { label: '連載中', value: 'r' },
        { label: '完結済', value: 'er' },
        { label: '短編', value: 't' },
      ],
      value: 'total',
    },
  } satisfies Filters;
}

export default new NocturneNovels();
