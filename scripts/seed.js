'use strict';

/**
 * 可选演示数据。默认拒绝执行，必须显式设置 SEED_DEMO=true。
 * 不覆盖同名用户或同 slug 作品，可安全重复运行。
 */

require('dotenv').config();

const Database = require('../db');
const { checkPasswordStrength } = require('../lib/password');
const { slugify, countWords } = require('../lib/validate');

async function main() {
  if (process.env.SEED_DEMO !== 'true') {
    console.log('未写入数据。若确需演示内容，请设置 SEED_DEMO=true 后重试。');
    return;
  }

  const username = process.env.DEMO_AUTHOR_USERNAME || '墨客青舟';
  const password = process.env.DEMO_AUTHOR_PASSWORD;
  if (!password) throw new Error('DEMO_AUTHOR_PASSWORD is required when SEED_DEMO=true');
  const strength = checkPasswordStrength(password, { username });
  if (!strength.ok) throw new Error(`DEMO_AUTHOR_PASSWORD 不安全：${strength.error}`);

  const db = new Database();
  await db.init();
  try {
    let author = db.users.findByUsername(username);
    if (!author) {
      author = await db.users.create({
        username,
        password,
        displayName: '青舟',
        role: 'author',
        bio: '写江湖风雨，也写人间灯火。'
      });
      console.log(`已创建演示作者：${username}`);
    } else {
      console.log(`演示作者已存在，跳过创建：${username}`);
    }

    const title = '长街听雨';
    const slug = slugify(title, 'demo-novel');
    let novel = db.novels.findBySlug(slug);
    if (!novel) {
      const category = db.categories.findBySlug('wuxia');
      novel = db.novels.create({
        title,
        slug,
        authorId: author.id,
        penName: '青舟',
        synopsis: '一封没有署名的旧信，将少年沈砚引入江南连绵的雨幕。长街尽头，有人等他还一柄剑，也有人等他揭开十年前的真相。',
        categoryId: category?.id || null,
        reviewStatus: 'approved'
      });
      const tagNames = ['武侠', '悬疑', '成长'];
      db.tags.setForNovel(novel.id, tagNames);

      const chapters = [
        {
          title: '第一章 雨夜来客',
          content: '暮春的雨落了整整三日。\n\n沈砚关上药铺最后一扇窗时，长街尽头忽然传来马蹄声。那声音不急，却每一下都像踏在旧事上。\n\n来客把一封沾水的信放在柜台上，只说了一句：“去临安，找回你父亲留下的剑。”\n\n烛火摇晃，信封背面那枚褪色的朱印，沈砚曾在母亲的遗物里见过。'
        },
        {
          title: '第二章 旧剑无锋',
          content: '城南铁匠铺早已荒废。沈砚推门进去，灰尘在晨光里缓慢翻涌。\n\n墙上只挂着一柄无锋旧剑，剑鞘刻有两个小字：听雨。\n\n他伸手握住剑柄的刹那，院外响起三声极轻的敲门。第一声是问路，第二声是示警，第三声——是江湖人的催命符。'
        },
        {
          title: '第三章 渡口灯火',
          content: '渡船离岸时，雨终于停了。\n\n沈砚回头望见城门边站着那个送信人，对方没有追来，只抬手指了指江面。\n\n一盏无人掌舵的小灯顺流而下，灯罩上写着他的名字。沈砚忽然明白，从他拆开那封信开始，临安路上所有人都已知道他要来。'
        }
      ];
      for (const item of chapters) {
        db.chapters.create({
          novelId: novel.id,
          title: item.title,
          content: item.content,
          wordCount: countWords(item.content),
          reviewStatus: 'approved'
        });
      }
      novel = db.novels.recountChapters(novel.id);
      db.novels.reindex(novel, tagNames);
      console.log(`已创建演示作品：《${title}》（${chapters.length} 章）`);
    } else {
      console.log(`演示作品已存在，跳过创建：《${title}》`);
    }
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error('演示数据写入失败：', error.message);
  process.exit(1);
});
