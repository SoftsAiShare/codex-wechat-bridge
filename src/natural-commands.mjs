import { semanticCommand, speechBody } from './command-encoder.mjs';

// Only explicit slash commands can use these aliases. Never scan a chat prompt.
// Resolve read-only questions by topic after removing the request wording.
// Keep the original text for search terms, slash arguments and state changes.
const topics = [
  [/^(?:所有|全部|当前|目前|正在|我的)?的?(?:在)?后台(?:正在)?(?:运行|执行|挂着|跑)?(?:中)?的?(?:任务|作业)(?:列表|清单|状态|进度|进展|怎么样了?|有哪些|有几个)?$/, '/jobs'],
  [/^(?:最近|之前|刚才)(?:这|那)?几轮(?:都)?(?:问|聊|说)(?:了|过)?(?:啥|什么)(?:内容)?$/, '/history'],
  [/^(?:我(?:刚|刚刚|刚才|上次)|(?:刚刚|刚才|上次)我)(?:问你|说|发)(?:的|过的)(?:那条消息|那句话|问题)(?:是啥|是什么)$/, '/history'],
  [/^(?:上次|之前|刚才)(?:我们)?(?:都)?(?:聊|说|讨论)(?:了|过)?(?:些)?(?:什么|啥)(?:内容)?$/, '/history'],
  [/^(?:现在|当前|目前)?(?:的)?(?:微信|桥接)?连接的?状态$/, '/status'],
  [/^(?:现在|目前|当前)的?(?:访问)?权[限线](?:是什么|是啥|如何)$/, '/permission'],
  [/^(?:电脑上|本机|手机上)(?:能|可以)(?:连接|接入|继续聊)的(?:全部|所有)?(?:对话|会话|聊天)$/, '/sessions'],
  [/^(?:当前的?)?(?:推理|思考)强度(?:是多少|等级)?$/, '/effort'],
  [/^(?:当前|本轮|本次|这次|现在|目前)?的?(?:任务的?)?进[渡度](?:如何|怎么样|怎样)了?$/, '/progress'],
  [/^(?:这轮|本轮|这次)(?:咋|怎么)还没回(?:复)?$|^还有多久能轮到我$/, '/progress'],
  [/^(?:上次|最近|最新|上回|刚才)(?:一[次条])?的?(?:失败|中断|报错|错误)(?:的?原因|详情|记录|信息)?$/, '/errors'],
  [/^(?:检查)?(?:错[误吴]|报[错措])(?:日志|记录)(?:在哪)?$/, '/errors'],
  [/^(?:微信)?(?:桥接)?(?:这边的)?(?:最近的?)?(?:操作轨迹|(?:操作|运行)?(?:日志|日只))(?:在哪)?$/, '/logs'],
  [/^(?:当前|当下)?的?(?:访问级别|权限级别|访问权线|读写权限)$/, '/permission'],
  [/^(?:完全访问(?:到底)?开着没|(?:这个|当前)目录是只读的[么吗]|我(?:到底)?有没有写权限)$/, '/permission'],
  [/^(?:下次(?:计划|任务)(?:在)?哪个时间执行|(?:我这边)?(?:一共)?设了几个任务|自己建的任务清单)$/, '/tasks'],
  [/^(?:电脑端?|自动)?接管状态$/, '/status'],
  [/^(?:连接的(?:会话|对话)名字发我一下|还跟电脑保持连接吗)$/, '/status'],
  [/^(?:上面|之前)?没(?:显示|展示)完的(?:对话|会话|聊天)$/, '/more'],
  [/^(?:(?:刚刚|刚才|上次)(?:那段回复没看清再发一次|那一轮你是怎么回复我的)|(?:重新看下)?最近的聊天内容)$/, '/history'],
  [/^还有几个点就用完了$/, '/usage cached'],
  [/^可选的(?:思考|推理)等级都是什么$/, '/models'],
  [/^(?:下一页|更多)(?:的)?(?:对话|会话|聊天)?$/, '/more'],
  [/^(?:当前的?|正在使用的|已连接的|已绑定的)(?:对话|会话|聊天)$/, '/status'],
  [/^(?:当前|本次|执行|运行)?进度$/, '/progress'],
  [/^(?:当前|本次|正在执行|正在运行)的?任务$/, '/progress'],
  [/^(?:(?:当前|本次)的?)?任务的?(?:执行|运行)?(?:状态|进度|进展)$/, '/progress'],
  [/^(?:当前|连接|桥接|微信桥接|运行)?状态$/, '/status'],
  [/^(?:当前的?)?(?:访问)?权限$/, '/permission'],
  [/^(?:当前的?)?(?:账号|账户)?(?:用量|剩余额度)$/, '/usage'],
  [/^(?:最近|桥接)?日志$/, '/logs'],
  [/^(?:最近错误|错误日志|最近的?报错)$/, '/errors'],
  [/^(?:帮助|命令列表|指令列表|全部命令|所有命令|所有指令)$/, '/help'],
  [/^(?:菜单|常用命令|简短帮助)$/, '/h'],
  [/^(?:当前的?)?(?:对话历史|会话历史|历史消息|聊天记录)$/, '/history'],
  // Match the active task above before interpreting unqualified tasks as schedules.
  [/^(?:(?:我|所有|全部|当前|现有|已有)的?){0,3}(?:定时|计划)?任务(?:列表|清单)?$/, '/tasks'],
  [/^(?:(?:所有|全部|当前)的?)?(?:可用的?|可选的?)?模型(?:列表|清单)?$/, '/models'],
  [/^(?:对话|会话|聊天)(?:列表|清单)?$/, '/sessions'],
];
const englishQueries = [
  [/^(?:list|show|check) (?:all )?(?:my )?background (?:jobs|tasks)$/i,'/jobs'],
  [/^show old (?:sesisons|sessions)$/i, '/sessions'],
  [/^next pagge$/i, '/more'],
  [/^current sess?ion status$/i, '/status'],
  [/^(?:what recurring jobs did I set up|can I get a list of my scheduled jobs)$/i, '/tasks'],
  [/^what was the previous reply here$/i, '/history'],
  [/^show me all supported models(?: please)?$/i, '/models'],
  [/^(?:list|show) (?:all )?(?:my )?(?:chats|sessions|conversations)$/i, '/sessions'],
  [/^(?:(?:show|give)(?: me)? (?:the )?)?(?:next page|more chats)$/i, '/more'],
  [/^show status$/i, '/status'],
  [/^check progress$/i, '/progress'],
  [/^(?:list|show) (?:all )?(?:my )?(?:scheduled )?(?:tasks|jobs)$/i, '/tasks'],
  [/^list models$/i, '/models'],
];

const requestVerb = /^(?:展示|显示|列出来|列出|列举|查看|查询|查阅|调出|看看|看|列|罗列|翻到|查一查|查查|查)(?:一下|下(?!一页))?(?:给我)?/;
function readQuery(line) {
  for (const [pattern, command] of englishQueries) if (pattern.test(line)) return command;
  const compact = line.replace(/\s+/g,'').replace(/(?:可以吗|好吗|吧|呢|呀|啊)$/, '');
  // A suffix such as 状态查询 is the same lookup as 查询状态. Keep new
  // quota phrasings on the cached path to avoid a paid relay probe.
  const postfix = /(?:查看|查询|查查)(?:一下|下)?$/;
  const subject = compact.replace(postfix,'')
    .replace(/^(?:能不能|能否|可以|能|我想|我要)(?:给我|帮我|告诉我)?/, '')
    .replace(/^(?:把|将)/,'')
    .replace(requestVerb,'')
    .replace(/(?:都|全部)?(?:展示|显示|列举|列|罗列)(?:一下|下|出来|出)?(?:给我看看|给我看|给我)?$/, '')
    .replace(/^(?:我|本机|当前|现在)?(?:都)?有哪些(?:可用的?)?/, '')
    .replace(/(?:都)?有哪些$/, '');
  const result = /^(?:(?:定时|计划)?任务(?:编号)?第?#?([1-9]\d{0,8}|[一二两三四五六七八九十])号?|第?([1-9]\d{0,8}|[一二两三四五六七八九十])(?:个|号)(?:定时|计划)?任务)的?(?:最新|最近|上次)?(?:执行)?结果$/.exec(subject.normalize('NFKC'));
  if (result) return '/result ' + ordinal((result[1] || result[2]).replace('两','二'));
  if (/^(?:把)?(?:手机上|本机)?(?:能|可以)(?:接着聊|接进去|继续聊)的(?:会话|对话)?(?:都)?(?:列一下|列下|列出来|发来瞧下|列表)$/.test(compact)) return '/sessions';
  if (/^(?:(?:下边|后面|下面)的(?:会话|对话)(?:也)?列一列|第二页也给我发过来)$/.test(compact)) return '/more';
  const history = /^最近([0-9]+|[一二三四五六七八九十])轮(?:对话|会话|消息|记录)?$/.exec(subject);
  if (history) return '/history ' + ordinal(history[1]);
  for (const [pattern, command] of topics) {
    if (pattern.test(subject)) return command==='/usage' && postfix.test(compact) ? '/usage cached' : command;
  }

  // List modifiers can appear in different orders, e.g. 所有本地 / 本地全部.
  const list = subject.replace(/^(?:(?:我的|我(?=所有|全部)|本机|本地|电脑上|当前|现在|已有|现有|最近|历史|之前|可用|所有|全部|未归档|codex)的?){1,6}/i,'');
  if (/^(?:对话|会话|聊天)(?:列表|清单)?$/.test(list)) return '/sessions';
}

// Unknown commands are never executed. Suggest a relevant example locally.
export function unknownCommand(text,t,copies = []) {
  // Only fixed command names and validated numbers become copyable replies.
  const action = /^(?:请)?(暂停|恢复|删除|立即执行|执行)\s*(?:定时|计划)?任务\s*#?([1-9]\d{0,8})[。.!！]*$/.exec(speechBody(text.slice(1)));
  if (action) {
    const op = {暂停:'pause',恢复:'resume',删除:'delete',立即执行:'run',执行:'run'}[action[1]];
    const command = '/' + op + ' ' + action[2];
    copies.push(command);
    return t('尚未执行。如需确认，请发送 ' + command,'Nothing was run. To confirm, send ' + command);
  }
  const background = /后台|后抬|\bbackground\b/i.test(text);
  const taskQuery = background || /任务|定时|\b(?:tasks?|jobs?)\b/i.test(text);
  const proposed = semanticCommand(text).choices;
  // A request about a schedule should never suggest interrupting a live turn.
  const stopHint = taskQuery && proposed?.[0]==='/stop' &&
    /当前|这次|这条|本轮|正在|\b(?:current|running|this)\b/i.test(text) &&
    !/定时|计划任务|所有|全部|删除|\b(?:scheduled|all|delete)\b/i.test(text);
  const choices = taskQuery && !stopHint ? undefined : proposed;
  const hint = background ? '/jobs' : taskQuery ? '/tasks · /progress' : [
    [/对话|会话|聊天|chats?|sessions?/i, '/sessions · /sessions 关键词 · /history'],
    [/进度|排队|状态/, '/progress · /status'],
    [/模型|思考强度/, '/models · /effort'],
    [/权限|授权/, '/permission'],
  ].find(([pattern])=>pattern.test(text))?.[1];
  if (choices?.length && (stopHint || choices[0].startsWith('/switch ') || !hint || choices.some(c=>hint.includes(c.split(' ')[0])))) {
    const number = /^[a-z]+[ \t]+([1-9]\d{0,8})[。.!！?？]*$/i.exec(speechBody(text.slice(1)))?.[1];
    const commands = choices.map(c => number && /^\/(?:switch|run|pause|resume|delete|result|history)$/.test(c) ? c + ' ' + number : c);
    copies.push(...new Set(commands));
    const options = commands.join('  ·  ');
    return t('未识别为明确命令，未执行。请发送你需要的命令：' + options,
      'Command unclear. Nothing was run. Send one of these commands: ' + options);
  }
  if (!hint) return t('未识别的命令，请发送 /h 或 /help。','Unknown command. Send /h or /help.');
  copies.push(...new Set(hint.split(' · ').filter(c => !c.includes('关键词'))));
  return t('未识别的命令，可试试 ' + hint + '。发送 /help 查看全部命令。',
    'Unknown command. Try ' + hint.replace('关键词','keyword') + ' or /help.');
}

const ordinal = value => /^\d+$/.test(value) ? value : '零一二三四五六七八九十'.indexOf(value);

// Dictation may insert pauses and sentence endings. Only return a canonical
// command after matching the whole utterance. Never rewrite free-form arguments.
function dictatedAlias(body) {
  if (body.length>240 || /[\r\n/\\]/.test(body)) return;
  const spoken=speechBody(body);
  const question=/[?？]/.test(body) || /^请问/.test(spoken);
  const line=spoken.replace(/[。.!！?？]+$/,'').trimEnd();
  if (/^(?:h|help|status|progress|tasks|jobs|sessions|more|history|next|last|resend|models?|effort|logs|errors|diagnose|doctor|account|provider|permission)$/i.test(line))
    return '/'+line.toLowerCase();
  const numbered=/^(history|result|switch|connect|fg|stop)\s+([1-9]\d{0,8}|[一二两三四五六七八九十])$/i.exec(line);
  if (numbered && (!question || /^(history|result)$/i.test(numbered[1])))
    return '/'+numbered[1].toLowerCase()+' '+ordinal(numbered[2].replace('两','二'));
  if (!question && /^(?:bg|stop|interrupt|cancel|back|new)$/i.test(line)) return '/'+line.toLowerCase();
  if (!question && /^(?:请你?|麻烦你?)?(?:帮我)?(?:把|将)?(?:当前|这个|本次|这条)?(?:的)?(?:任务|对话|执行)?(?:转入?|转到|放到|挂到|切到|移到)后台(?:执行|运行|继续执行)?$/.test(line)) return '/bg';
  if (!question) {
    const job=/^(?:请你?|麻烦你?)?(?:帮我)?(回到|返回|切回|中断|停止)(?:第?([1-9]\d{0,8}|[一二两三四五六七八九十])(?:个|号)后台任务|后台任务\s*第?\s*([1-9]\d{0,8}|[一二两三四五六七八九十])号?)$/.exec(line);
    if (job) return (/^(中断|停止)$/.test(job[1])?'/stop ':'/fg ')+ordinal((job[2]||job[3]).replace('两','二'));
    if (/^(?:中断(?:当前|本次)?(?:对话|任务|执行)?|停止(?:当前|本次)(?:对话|任务|执行))$/.test(line)) return '/stop';
  }
  if ((spoken===body && !body.endsWith('.')) || /(?:搜索|查找|搜一下|标题|包含|关于|相关|有关)|\b(?:search|find)\b/i.test(body)) return;
  const alias=naturalCommand(line+(question?'？':''));
  if (alias.startsWith('/')) return alias==='/usage'?'/usage cached':alias;
}

export function slashCommand(text) {
  if (!text.startsWith('/')) return text;
  const command = text.trimEnd();
  const body = command.slice(1).trim();
  if (!body || body.startsWith('/')) return command;
  if (/^(?:chat|task|workspace|sessions|model|permission)\s+\S/i.test(body)) return command;
  const dictated=dictatedAlias(body);
  if (dictated) return dictated;
  const alias = naturalCommand(body);
  return alias !== body ? alias : command;
}

function naturalCommand(text) {
  if (!text || text.startsWith('/') || text.length > 240 || /[\r\n]/.test(text)) return text;
  const line = text.trim().replace(/[。！？!?]+$/, '').trim()
    .replace(/^(?:麻烦你?|请问|请你?)?\s*(?:帮我|给我|为我)?\s*/, '').replace(/^please\s+/i, '');
  if (!line || line.startsWith('/')) return text;
  const query = readQuery(line);
  if (query) return query;

  const search = /^(?:搜索|查找|搜一下)[，,]?\s*(?:对话|会话)(?:\s*[:：，,]\s*|\s+)(.+)$/.exec(line)
    ?? /^(?:(?:搜索|查找)|(?:展示|显示|列出|查看)(?:一下)?)(?:所有|全部)?(?:标题)?(?:包含|含有|关于|与)(.+?)(?:相关|有关)?的(?:所有|全部)?(?:对话|会话)$/.exec(line)
    ?? /^(?:search|find) (?:chats|sessions|conversations) (.+)$/i.exec(line);
  if (search) {
    const term = search[1].trim().replace(/^“(.+)”$|^「(.+)」$|^"(.+)"$/, '$1$2$3').trim();
    if (term) return '/sessions ' + term;
  }

  // Questions and descriptions must not change a binding or setting.
  if (/[?？]/.test(text) || /^请问/.test(text)) return text;

  // Only a switch verb may omit the chat noun. The regular /switch handler
  // validates the cached page, expiry and target session.
  const shortSwitch = /^(?:切换到?|切到|换到)\s*第?\s*([0-9０-９]+|[一二三四五六七八九十])\s*(?:个|条|号)?$/.exec(line);
  if (shortSwitch) return '/switch ' + ordinal(shortSwitch[1].normalize('NFKC'));

  const selection = /^(?:切换到?|切到|连接到?|进入|打开)\s*第?\s*(\d+|[一二三四五六七八九十])\s*(?:个|条|号)?(?:对话|会话)$/.exec(line)
    ?? /^(?:切换到?|切到|连接到?|进入|打开)(?:对话|会话)\s*(\d+)$/.exec(line)
    ?? /^switch to (?:chat|session|conversation) (\d+)$/i.exec(line);
  if (selection) return '/switch ' + ordinal(selection[1]);
  if (/^(?:返回到?|回到|切回到?)\s*(?:上一个|上一条|上次|上一次)的?\s*(?:对话|会话|聊天)$|^go back to the previous chat$/i.test(line)) return '/back';
  // Reuse /effort validation, model-specific levels and queue ordering.
  const effort = /^(?:修改|调整|更改|设置|切换)\s*(?:思考|推理)强度\s*(?:为|到|成|[:：])\s*(\S+)$/.exec(line)
    ?? /^(?:把|将)?\s*(?:思考|推理)强度\s*(?:修改|调整|更改|设置|改|调|设)(?:为|到|成)\s*(\S+)$/.exec(line);
  if (effort && /^(?:[a-z][a-z0-9_-]{0,31}|关闭|最低|低|中|高|极高|最高|超高|持续|默认|自动)$/i.test(effort[1]))
    return '/effort ' + effort[1];
  if (/^(?:(?:新建|创建|开启)(?:一个)?新?(?:对话|会话)|start a new chat)$/i.test(line)) return '/new';
  return text;
}
