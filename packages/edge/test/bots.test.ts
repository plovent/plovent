/**
 * Telling a bot's events from a person's (`bots.ts`, API.md §4.9): a corpus
 * of people's browsers, in-app browsers and WebViews that nothing may mark,
 * whatever network they come from; one of bots that must be told; and what
 * each sign adds, alone and together.
 */

import { cutUserAgent } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import {
	type BotRequest,
	botRequestOf,
	cloudflareVerdictOf,
	isDatacenterNetwork,
	isSearchCrawl,
	markedEvent,
	previewFetch,
	screenEvent,
	senderOf,
	userAgentBot,
	userAgentReason,
} from "../src/bots.ts";

/** People's browsers, as they sent them in 2024 to 2026: none may ever be marked. */
const PEOPLE = {
	"Chrome, Windows":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
	"Chrome, Windows, full version":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.7499.193 Safari/537.36",
	"Chrome, macOS":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
	"Chrome, Linux":
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
	"Chrome, ChromeOS":
		"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
	"Chrome, Android":
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
	"Chrome, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.6312.122 Mobile/15E148 Safari/604.1",
	"Safari, macOS":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15",
	"Safari, iPhone":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
	"Safari, iPhone, iOS 26":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
	"Safari, iPad":
		"Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
	"Firefox, Windows":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:144.0) Gecko/20100101 Firefox/144.0",
	"Firefox, macOS":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:143.0) Gecko/20100101 Firefox/143.0",
	"Firefox, Linux":
		"Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0",
	"Firefox, Android": "Mozilla/5.0 (Android 14; Mobile; rv:144.0) Gecko/144.0 Firefox/144.0",
	"Firefox, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/129.0 Mobile/15E148 Safari/605.1.15",
	"Edge, Windows":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
	"Edge, Android":
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36 EdgA/142.0.0.0",
	"Edge, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/125.2535.60 Mobile/15E148 Safari/605.1.15",
	"Edge, legacy":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.3538.102 Safari/537.36 Edge/18.18363",
	"Samsung Internet, phone":
		"Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36",
	"Samsung Internet, tablet":
		"Mozilla/5.0 (Linux; Android 13; SAMSUNG SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Safari/537.36",
	Opera:
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 OPR/124.0.0.0",
	"Opera, Android":
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 OPR/92.0.0.0",
	"Opera Mini":
		"Opera/9.80 (Android; Opera Mini/7.6.40234/191.308; U; en) Presto/2.12.423 Version/12.16",
	"Yandex Browser":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 YaBrowser/25.8.0.0 Safari/537.36",
	"Yandex app":
		"Mozilla/5.0 (Linux; arm_64; Android 13; SM-A525F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.217 YaApp_Android/24.51.1 YaSearchBrowser/24.51.1 BroPP/1.0 SA/3 Mobile Safari/537.36",
	"UC Browser":
		"Mozilla/5.0 (Linux; U; Android 11; en-US; RMX2193 Build/RP1A.201005.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/78.0.3904.108 UCBrowser/13.4.0.1306 Mobile Safari/537.36",
	"Mi Browser":
		"Mozilla/5.0 (Linux; U; Android 13; en-us; 2201117TY Build/TKQ1.221114.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/112.0.5615.136 Mobile Safari/537.36 XiaoMi/MiuiBrowser/14.10.0-gn",
	"Huawei Browser":
		"Mozilla/5.0 (Linux; Android 10; HarmonyOS; ELS-NX9; HMSCore 6.13.0.302) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 HuaweiBrowser/15.0.4.312 Mobile Safari/537.36",
	"DuckDuckGo, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 DuckDuckGo/7 Safari/605.1.15",
	Whale:
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Whale/4.32.315.22 Safari/537.36",
	QQBrowser:
		"Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.71 Safari/537.36 Core/1.94.244.400 QQBrowser/12.5.5646.400",
	"Internet Explorer 11": "Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko",
	"Internet Explorer 10": "Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.2; Trident/6.0)",
	"Facebook, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.37.103;FBBV/612345678;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/0]",
	"Facebook, Android":
		"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/478.0.0.42.108;]",
	"Messenger, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/MessengerForiOS;FBAV/470.0.0.37.103;FBBV/612345678;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/5]",
	"Instagram, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 340.0.6.21.84 (iPhone15,3; iOS 17_5; en_US; en; scale=3.00; 1290x2796; 618023787)",
	"Instagram, Android":
		"Mozilla/5.0 (Linux; Android 13; SM-A536B Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.134 Mobile Safari/537.36 Instagram 339.0.0.30.105 Android (33/13; 450dpi; 1080x2177; samsung; SM-A536B; a53x; s5e8825; en_US; 621587113)",
	"LinkedIn, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]/9.30.1455",
	"Pinterest, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15D100 [Pinterest/iOS]",
	"Pinterest, Android":
		"Mozilla/5.0 (Linux; Android 13; SM-G991B Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/125.0.6422.165 Mobile Safari/537.36 [Pinterest/Android]",
	"Snapchat, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Snapchat/13.0.0.42 (like Safari/8618.2.12.10.4, panda)",
	"TikTok, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 musical_ly_35.0.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US ByteFullLocale/en isDarkMode/0 WKWebView/1 RevealType/Dialog BytedanceWebview/d8a21c6",
	"TikTok, Android":
		"Mozilla/5.0 (Linux; Android 12; SM-G973F Build/SP1A.210812.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.230 Mobile Safari/537.36 trill_340103 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/musical_ly app_version/34.1.3 ByteLocale/en ByteFullLocale/en Region/US AppId/1233 Spark/1.5.0.3-bugfix AppVersion/34.1.3 BytedanceWebview/d8a21c6",
	"X, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/10.50",
	"Line, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.10.0",
	"WeChat, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003137) NetType/WIFI Language/zh_CN",
	"KakaoTalk, Android":
		"Mozilla/5.0 (Linux; Android 13; SM-S908N Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.6367.179 Mobile Safari/537.36;KAKAOTALK 2410560",
	"Telegram, Android":
		"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36 Telegram-Android/11.0.0 (Google Pixel 8; Android 14; SDK 34; HIGH)",
	"Reddit, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Reddit/Version 2024.30.0/Build 1663389/iOS Version 17.5",
	"Google app, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/320.0.648298796 Mobile/15E148 Safari/604.1",
	"Google app, Android":
		"Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36 GSA/15.32.36.29.arm64",
	"Baidu app, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SP-engine/2.80.0 main%2F1.0 baiduboxapp/13.62.0.10 (Baidu; P2 17.5) NABar/1.0",
	"Naver app, iOS":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 NAVER(inapp; search; 2000; 12.6.3; 15PROMAX)",
	"Android WebView":
		"Mozilla/5.0 (Linux; Android 13; SM-A135F Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36",
	"iOS WKWebView":
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
	"Slack, Electron":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Slack/4.41.97 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36 Sonic Slack_SSB/4.41.97",
	"Discord, Electron":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9165 Chrome/124.0.6367.243 Electron/30.2.0 Safari/537.36",
	"Microsoft Teams":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0 Teams/24295.605.3225.8804/49",
	"Steam overlay":
		"Mozilla/5.0 (Windows; U; Windows NT 10.0; en-US; Valve Steam GameOverlay/1729729374; ) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.183 Safari/537.36",
	"Samsung TV":
		"Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36 (KHTML, like Gecko) 94.0.4606.31/7.0 TV Safari/537.36",
	"LG TV":
		"Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 WebAppManager",
	"PlayStation 5":
		"Mozilla/5.0 (PlayStation; PlayStation 5/6.00) AppleWebKit/605.1.15 (KHTML, like Gecko)",
	Xbox: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox Series X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/48.0.2564.82 Safari/537.36 Edge/20.02",
	"Kindle, Silk":
		"Mozilla/5.0 (Linux; Android 9; KFTRWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/130.4.1 like Chrome/130.0.6723.102 Safari/537.36",
	"Nintendo Switch":
		"Mozilla/5.0 (Nintendo Switch; WifiWebAuthApplet) AppleWebKit/606.4 (KHTML, like Gecko) NF/6.0.1.15.4 NintendoBrowser/5.1.0.20393",
	KaiOS:
		"Mozilla/5.0 (Mobile; LYF/F300B/LYF-F300B-001-01-15-130718-i;Android; rv:48.0) Gecko/48.0 Firefox/48.0 KAIOS/2.5",
	"Cubot phone":
		"Mozilla/5.0 (Linux; Android 10; CUBOT_X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36",
	"Cubot phone, its model last":
		"Mozilla/5.0 (Linux; Android 13; CUBOT KINGKONG POWER) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
	"Cubot phone, WebView":
		"Mozilla/5.0 (Linux; Android 11; CUBOT; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36",
} as const;

/** Bots, each with what it must be told as. */
const BOTS = {
	ua_bot: [
		"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		"Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.122 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		"Mozilla/5.0 (compatible; Google-InspectionTool/1.0)",
		"AdsBot-Google (+http://www.google.com/adsbot.html)",
		"Mediapartners-Google",
		"Mozilla/5.0 (X11; Linux x86_64; Storebot-Google/1.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.88 Safari/537.36",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
		"Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)",
		"Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)",
		"DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)",
		"Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)",
		"PloventAudit/1.0 (+https://plovent.com/docs/search#audit)",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
		"Mozilla/5.0 (compatible; SeznamBot/4.0; +https://o-seznam.cz/napoveda/vyhledavani/en/seznambot-crawler/)",
		"Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)",
		"facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
		"Twitterbot/1.0",
		"LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
		"Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
		"Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
		"TelegramBot (like TwitterBot)",
		"Mozilla/5.0 (compatible; Pinterestbot/1.0; +http://www.pinterest.com/bot.html)",
		"Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)",
		"Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)",
		"Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.com/)",
		"Mozilla/5.0 (compatible; DotBot/1.2; +https://opensiteexplorer.org/dotbot; help@moz.com)",
		"Screaming Frog SEO Spider/20.0",
		"Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)",
		"Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)",
		"Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse",
		"http.rb/5.1.1 (Mastodon/4.2.0; +https://mastodon.social/)",
		"Mozilla/5.0 (compatible; FooBot/1.0)",
		"SomeCrawler/2.0",
		"Mozilla/5.0 (compatible; heritrix/3.4.0 +https://example.org)",
	],
	ua_ai_agent: [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
		"CCBot/2.0 (https://commoncrawl.org/faq/)",
		"Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_10_1) AppleWebKit/600.2.5 (KHTML, like Gecko) Version/8.0.2 Safari/600.2.5 (Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)",
		"meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
		"Mozilla/5.0 (Linux; Android 7.0;) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)",
	],
	ua_automation: [
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.6099.109 Safari/537.36",
		"Mozilla/5.0 (Unknown; Linux x86_64) AppleWebKit/538.1 (KHTML, like Gecko) PhantomJS/2.1.1 Safari/538.1",
		"Lightpanda/1.0",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Cypress/13.6.0 Chrome/118.0.5993.159 Electron/27.1.3 Safari/537.36",
		"Mozilla/5.0 (darwin) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/24.1.0",
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HappyDOM/0.0.0",
		"Mozilla/5.0 (Unknown; Linux x86_64) AppleWebKit/534.34 (KHTML, like Gecko) wkhtmltopdf Safari/534.34",
	],
	ua_http_client: [
		"curl/8.7.1",
		"Wget/1.21.4",
		"python-requests/2.32.3",
		"Python-urllib/3.12",
		"python-httpx/0.27.0",
		"Go-http-client/2.0",
		"node-fetch/1.0 (+https://github.com/bitinn/node-fetch)",
		"axios/1.7.2",
		"undici",
		"okhttp/4.12.0",
		"Java/17.0.2",
		"Apache-HttpClient/4.5.14 (Java/17.0.8)",
		"Scrapy/2.11.2 (+https://scrapy.org)",
		"PostmanRuntime/7.39.0",
		"Deno/1.45.2",
		"Bun/1.1.20",
	],
	ua_impossible: [
		"Mozilla/5.0",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.1234 Safari/537.36",
		"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.12345 Mobile Safari/537.36",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.3",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edge/16.16299",
		"Mozlila/5.0 (Linux; Android 7.0; SM-G892A Bulid/NRD90M; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/60.0.3112.107 Mobile Safari/537.36",
	],
} as const;

const HOME = { asn: 7922, asOrganization: "Comcast Cable Communications, LLC" };
const AWS = { asn: 16509, asOrganization: "Amazon.com, Inc." };

/** What a request is read as, a browser's own from a home network unless said. */
function read(overrides: Partial<BotRequest> = {}): BotRequest {
	return {
		visitor: true,
		forwarded: false,
		userAgent: PEOPLE["Chrome, Windows"],
		headlessHints: false,
		acceptLanguage: true,
		secFetch: true,
		network: HOME,
		cloudflare: null,
		country: "US",
		...overrides,
	};
}

/** A browser library's page view sent with `userAgent`, the request's own too. */
function pageview(userAgent: string, properties: Record<string, unknown> = {}, lib = "web") {
	return {
		event: "$pageview",
		distinct_id: "visitor",
		properties: { $lib: lib, $raw_user_agent: userAgent, ...properties },
	};
}

describe("a person's browser", () => {
	it.each(Object.entries(PEOPLE))("%s says nothing of a bot", (_name, agent) => {
		expect(userAgentReason(agent)).toBeNull();
		for (const lib of ["web", "posthog-js", "plovent-browser"]) {
			expect(screenEvent(pageview(agent, {}, lib), read({ userAgent: agent }))).toBeNull();
		}
	});

	it.each(Object.entries(PEOPLE))(
		"%s is not marked from a cloud Cloudflare scores automated",
		(_name, agent) => {
			const request = read({
				userAgent: agent,
				network: AWS,
				cloudflare: { score: 1, verifiedBot: false },
			});
			expect(screenEvent(pageview(agent), request)).toBeNull();
		},
	);

	it.each(Object.entries(PEOPLE))(
		"%s is not marked through a proxy that sent none of its headers",
		(_name, agent) => {
			const request = read({
				userAgent: "node-fetch/1.0",
				forwarded: true,
				acceptLanguage: false,
				secFetch: false,
				network: AWS,
				cloudflare: { score: 1, verifiedBot: false },
			});
			expect(screenEvent(pageview(agent), request)).toBeNull();
		},
	);

	it("is not marked for a version posthog-js cut short at 1,000 characters", () => {
		const long = `${PEOPLE["Chrome, Windows"]} ${"x".repeat(1_100)}`;
		const cut = `${long.slice(0, 997)}...`;
		expect(screenEvent(pageview(cut), read({ userAgent: long }))).toBeNull();
	});
});

describe("a bot's user agent", () => {
	for (const [reason, agents] of Object.entries(BOTS)) {
		it.each(agents)(`is told as ${reason}: %s`, (agent) => {
			expect(userAgentReason(agent)).toBe(reason);
		});
	}

	it("names the bot as its maker writes it, the first a user agent gives", () => {
		const names = Object.values(BOTS)
			.flat()
			.map((agent) => userAgentBot(agent)?.name ?? null);
		expect(names).toEqual(expect.arrayContaining(["Googlebot", "AhrefsBot", "GPTBot", "curl"]));
		const named = (agent: string) => userAgentBot(agent)?.name;
		expect(named("TelegramBot (like TwitterBot)")).toBe("TelegramBot");
		expect(named("Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com)")).toBe(
			"Yahoo! Slurp",
		);
		expect(named(BOTS.ua_automation[0])).toBe("HeadlessChrome");
		expect(named("python-requests/2.32.3")).toBe("python-requests");
		expect(named("PloventAudit/1.0 (+https://plovent.com/docs/search#audit)")).toBe("PloventAudit");
		expect(named("Mozilla/5.0 (compatible; yandex.com/bots)")).toBe("Yandex");
		// A bot listed nowhere, by the name it gives itself; none where it gives none.
		expect(named("Mozilla/5.0 (compatible; FooBot/1.0)")).toBe("FooBot");
		expect(named("SomeCrawler/2.0")).toBe("SomeCrawler");
		expect(named("http.rb/5.1.1 (Mastodon/4.2.0; +https://mastodon.social/)")).toBeNull();
		// An impossible browser names nothing.
		expect(userAgentBot(BOTS.ua_impossible[0])).toEqual({ reason: "ua_impossible", name: null });
		expect(userAgentBot(PEOPLE["Chrome, Windows"])).toBeNull();
	});

	it("is who sent an event: its name, and its network where the request is its own", () => {
		const google = BOTS.ua_bot[0];
		expect(senderOf(pageview(google), read({ userAgent: google, network: AWS }))).toEqual({
			name: "Googlebot",
			network: AWS,
		});
		// A server's event: the user agent it forwards, never the server's network.
		expect(senderOf(pageview(google, {}, "posthog-node"), read({ network: AWS }))).toEqual({
			name: "Googlebot",
			network: null,
		});
		// A proxy's: the event's name, not its network.
		expect(senderOf(pageview(google), read({ userAgent: google, forwarded: true }))).toEqual({
			name: "Googlebot",
			network: null,
		});
		const chrome = PEOPLE["Chrome, Windows"];
		expect(senderOf(pageview(chrome), read({ headlessHints: true })).name).toBe("HeadlessChrome");
		expect(
			senderOf(
				pageview(chrome),
				read({ cloudflare: { score: 90, verifiedBot: true, category: "Monitoring & Analytics" } }),
			).name,
		).toBe("Cloudflare verified: Monitoring & Analytics");
		expect(senderOf(pageview(chrome), read()).name).toBeNull();
	});

	it("is certain from a browser's library, its own or its request's", () => {
		const google = BOTS.ua_bot[0];
		expect(screenEvent(pageview(google), read({ userAgent: google }))).toEqual({
			reasons: ["ua_bot"],
			certain: true,
			labelled: false,
		});
		// Its request's, where the event says none.
		expect(
			screenEvent(
				{ event: "$pageview", properties: { $lib: "plovent-browser" } },
				read({ userAgent: google }),
			),
		).toMatchObject({ reasons: ["ua_bot"], certain: true });
		// An HTTP library sending as a browser's library.
		expect(screenEvent(pageview("curl/8.7.1"), read({ userAgent: "curl/8.7.1" }))).toMatchObject({
			reasons: ["ua_http_client"],
			certain: true,
		});
	});

	it("is only a sign where it is impossible, and marks alone", () => {
		const agent = BOTS.ua_impossible[1];
		expect(screenEvent(pageview(agent), read({ userAgent: agent }))).toEqual({
			reasons: ["ua_impossible"],
			certain: false,
			labelled: false,
		});
	});

	it("only marks a server's or an app's event, by the user agent it forwards", () => {
		const server = (agent: string, lib: string | undefined = "posthog-node") => ({
			event: "$pageview",
			properties: { ...(lib ? { $lib: lib } : {}), $raw_user_agent: agent },
		});
		const fromServer = read({
			userAgent: "posthog-node/5.55.0",
			acceptLanguage: false,
			secFetch: false,
			network: AWS,
		});
		expect(screenEvent(server(BOTS.ua_bot[0]), fromServer)).toEqual({
			reasons: ["ua_bot"],
			certain: false,
			labelled: false,
		});
		expect(screenEvent(server(BOTS.ua_ai_agent[1], undefined), fromServer)).toMatchObject({
			reasons: ["ua_ai_agent"],
			certain: false,
		});
		// An API client the server forwards is its business, as is a malformed agent.
		expect(screenEvent(server("python-requests/2.32.3"), fromServer)).toBeNull();
		expect(screenEvent(server("Mozilla/5.0"), fromServer)).toBeNull();
		// Its own request is never read: a server's agent, headers and cloud.
		expect(
			screenEvent({ event: "e", properties: { $lib: "posthog-python" } }, fromServer),
		).toBeNull();
		expect(
			screenEvent({ event: "e", properties: {} }, read({ userAgent: "curl/8.7.1" })),
		).toBeNull();
	});

	it("is the event's own where a proxy changed the request's", () => {
		const person = PEOPLE["Safari, iPhone"];
		// A site behind CloudFront, its visitors' requests sent as CloudFront's.
		expect(screenEvent(pageview(person), read({ userAgent: "Amazon CloudFront" }))).toBeNull();
		expect(
			screenEvent(pageview(BOTS.ua_bot[0]), read({ userAgent: "Amazon CloudFront" })),
		).toMatchObject({ reasons: ["ua_bot"], certain: true });
	});
});

describe("an app's link preview, named at the user agent's start (API.md §5.71)", () => {
	it("is a preview's fetch, which the catalog leaves alone", () => {
		for (const userAgent of [
			"WhatsApp/2.23.20.0 A",
			"WhatsApp/2.2587.9 W",
			"whatsapp/2.24.1 i",
			"Viber/21.5.0.3 CFNetwork/1474 Darwin/23.0.0",
		]) {
			expect(previewFetch(userAgent), userAgent).toBe(true);
			expect(userAgentBot(userAgent), userAgent).toBeNull();
		}
	});

	it("is never the app's own browser, which carries the name after the browser's", () => {
		for (const userAgent of [
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/24.20.79",
			"Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36 Viber/23.1.0.3",
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
			"",
		]) {
			expect(previewFetch(userAgent), userAgent).toBe(false);
		}
	});
});

describe("a search crawl (API.md §5.49)", () => {
	it("is a user agent naming a search engine's crawler, or Cloudflare's verified search bot", () => {
		for (const userAgent of [
			"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
			"Googlebot-Image/1.0",
			"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
			"Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)",
			"DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)",
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
		]) {
			expect(isSearchCrawl(userAgent, null), userAgent).toBe(true);
		}
		const verified = (category: string) => ({ score: 1, verifiedBot: true, category });
		expect(isSearchCrawl("SomeEngine/1.0", verified("Search Engine Crawler"))).toBe(true);
		expect(isSearchCrawl(null, verified("Search Engine Optimization"))).toBe(true);
	});

	it("is never a person's, an AI crawler's, a link preview's, an ads check's or a verified bot of another category", () => {
		for (const userAgent of [
			PEOPLE["Chrome, macOS"],
			"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
			"facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
			"AdsBot-Google (+http://www.google.com/adsbot.html)",
			"Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5",
			"curl/8.7.1",
		]) {
			expect(isSearchCrawl(userAgent, null), userAgent).toBe(false);
		}
		expect(
			isSearchCrawl("SomeBot/1.0", { score: 1, verifiedBot: true, category: "AI Crawler" }),
		).toBe(false);
		expect(isSearchCrawl(null, null)).toBe(false);
	});
});

describe("a user agent longer than a client sends one", () => {
	const person = PEOPLE["Chrome, Windows"];
	/** A quarter of a million characters past a person's or a bot's, some a pattern starts again from. */
	const LONG: Record<string, [agent: string, reasons: string[] | null]> = {
		"a person's, padded": [`${person} ${"x".repeat(250_000)}`, null],
		"a person's, Chromium's version over and over": [
			`${person} ${"Chrome/100.".repeat(22_728)}`,
			null,
		],
		"a person's, a bot named past the cut": [
			`${person} ${"x".repeat(250_000)} Googlebot/2.1`,
			null,
		],
		"a bot's, padded": [`${BOTS.ua_bot[0]} ${"x".repeat(250_000)}`, ["ua_bot"]],
	};

	it.each(Object.entries(LONG))(
		"is read as a client would have sent it, in no time: %s",
		(_name, [long, reasons]) => {
			const cut = cutUserAgent(long);
			expect(cut).toHaveLength(1_000);
			const started = performance.now();
			const screened = screenEvent(pageview(long), read({ userAgent: long }));
			const sender = senderOf(pageview(long), read({ userAgent: long }));
			const said = userAgentBot(long);
			expect(performance.now() - started).toBeLessThan(500);
			expect(screened?.reasons ?? null).toEqual(reasons);
			expect(screened).toEqual(screenEvent(pageview(cut), read({ userAgent: cut })));
			expect(sender).toEqual(senderOf(pageview(cut), read({ userAgent: cut })));
			expect(said).toEqual(userAgentBot(cut));
			// A server's event, read only by the user agent it forwards.
			expect(screenEvent(pageview(long, {}, "posthog-node"), read())).toEqual(
				screenEvent(pageview(cut, {}, "posthog-node"), read()),
			);
		},
	);

	it("tells Chromium with EdgeHTML's token after any of its names, whatever is between", () => {
		expect(userAgentReason(`${person} Edge/16.16299`)).toBe("ua_impossible");
		// After a second and a third `Chrome/1xx.`, and with other tokens between.
		expect(userAgentReason(`${person} Chrome/100. Chrome/101. Edge/18.1`)).toBe("ua_impossible");
		expect(userAgentReason(`${person} Chrome/100.Chrome/101.Edge/12.`)).toBe("ua_impossible");
		expect(userAgentReason(`${person} Edg/143.0.0.0 OPR/124.0.0.0 Edge/17.17134`)).toBe(
			"ua_impossible",
		);
		// Not Chromium before 100, an EdgeHTML that never was, or the token first.
		expect(userAgentReason(PEOPLE["Edge, legacy"])).toBeNull();
		expect(userAgentReason(`${person} Edge/11.0`)).toBeNull();
		expect(userAgentReason(`${person} Edge/19.0`)).toBeNull();
		expect(userAgentReason(`Edge/16.16299 ${person}`)).toBeNull();
	});

	it("is not told impossible for where it was cut", () => {
		// 1,001 characters ending `Safari/537.36`: its first 1,000 end `Safari/537.3`, which no browser sends.
		const long = `${person} ${"x".repeat(1_001 - person.length - 15)} Safari/537.36`;
		expect(long).toHaveLength(1_001);
		expect(userAgentReason(long.slice(0, 1_000))).toBe("ua_impossible");
		expect(userAgentReason(long)).toBeNull();
		// The request's own, where the event names none.
		const request = botRequestOf(
			new Request("https://ingest.example.test/posthog/e/", {
				method: "POST",
				headers: { "user-agent": long, "accept-language": "en", "sec-fetch-mode": "cors" },
			}),
			true,
			HOME,
			null,
		);
		expect(
			screenEvent({ event: "$pageview", properties: { $lib: "plovent-browser" } }, request),
		).toBeNull();
	});
});

describe("what the SDK says", () => {
	it("keeps what posthog-js was told to keep: marked, never certain to drop", () => {
		const headless = BOTS.ua_automation[0];
		expect(
			screenEvent(pageview(headless, { $browser_type: "bot" }), read({ userAgent: headless })),
		).toEqual({ reasons: ["ua_automation", "client_bot"], certain: true, labelled: true });
		// Its own verdict alone marks.
		expect(
			screenEvent(pageview(PEOPLE["Chrome, macOS"], { $browser_type: "bot" }), read()),
		).toEqual({ reasons: ["client_bot"], certain: false, labelled: true });
		// A page view it renamed itself.
		expect(
			screenEvent(
				{ event: "$bot_pageview", properties: { $lib: "posthog-node", $browser_type: "bot" } },
				read(),
			),
		).toEqual({ reasons: ["client_bot"], certain: false, labelled: true });
		// It said browser: nothing of a person's.
		expect(
			screenEvent(pageview(PEOPLE["Chrome, macOS"], { $browser_type: "browser" }), read()),
		).toBeNull();
	});

	it("marks on the page's own signs, the strong alone and the weak with others", () => {
		for (const [signal, reason] of [
			["webdriver", "client_webdriver"],
			["automation", "client_automation"],
			["headless", "client_headless"],
		] as const) {
			expect(
				screenEvent(pageview(PEOPLE["Chrome, Linux"], { $bot_signals: [signal] }), read()),
			).toEqual({ reasons: [reason], certain: false, labelled: false });
		}
		expect(
			screenEvent(pageview(PEOPLE["Chrome, Linux"], { $bot_signals: ["no_languages"] }), read()),
		).toBeNull();
		expect(
			screenEvent(
				pageview(PEOPLE["Chrome, Linux"], { $bot_signals: ["no_languages"] }),
				read({ userAgent: PEOPLE["Chrome, Linux"], acceptLanguage: false, secFetch: false }),
			),
		).toMatchObject({ reasons: ["no_accept_language", "no_sec_fetch", "client_no_languages"] });
		// Nothing it doesn't know.
		expect(
			screenEvent(
				pageview(PEOPLE["Chrome, Linux"], { $bot_signals: ["nonsense", 3, null] }),
				read(),
			),
		).toBeNull();
		expect(
			screenEvent(pageview(PEOPLE["Chrome, Linux"], { $bot_signals: "webdriver" }), read()),
		).toBeNull();
	});
});

describe("the request's headers and network", () => {
	const chrome = PEOPLE["Chrome, Windows"];

	it("never mark from the network alone, a cloud's and Cloudflare's score together", () => {
		expect(screenEvent(pageview(chrome), read({ network: AWS }))).toBeNull();
		expect(
			screenEvent(
				pageview(chrome),
				read({ network: AWS, cloudflare: { score: 1, verifiedBot: false } }),
			),
		).toBeNull();
		expect(
			screenEvent(
				pageview(chrome),
				read({ network: AWS, cloudflare: { score: 1, verifiedBot: false }, acceptLanguage: false }),
			),
		).toEqual({
			reasons: ["cloudflare_automated", "datacenter", "no_accept_language"],
			certain: false,
			labelled: false,
		});
	});

	it("mark where a browser left out its headers from a cloud", () => {
		expect(screenEvent(pageview(chrome), read({ acceptLanguage: false }))).toBeNull();
		expect(
			screenEvent(pageview(chrome), read({ acceptLanguage: false, secFetch: false })),
		).toBeNull();
		expect(
			screenEvent(pageview(chrome), read({ acceptLanguage: false, secFetch: false, network: AWS })),
		).toMatchObject({
			reasons: ["datacenter", "no_accept_language", "no_sec_fetch"],
			certain: false,
		});
	});

	it("ask Sec-Fetch only of browsers that always send it", () => {
		const bare = { acceptLanguage: false, secFetch: false, network: AWS };
		for (const agent of [
			PEOPLE["Safari, iPhone"],
			PEOPLE["Chrome, iOS"],
			PEOPLE["Firefox, iOS"],
			PEOPLE["Android WebView"],
			PEOPLE["UC Browser"],
		]) {
			expect(screenEvent(pageview(agent), read({ ...bare, userAgent: agent }))).toBeNull();
		}
		expect(
			screenEvent(
				pageview(PEOPLE["Firefox, Windows"]),
				read({ ...bare, userAgent: PEOPLE["Firefox, Windows"] }),
			),
		).toMatchObject({ reasons: ["datacenter", "no_accept_language", "no_sec_fetch"] });
	});

	it("are certain where Client Hints say HeadlessChrome, or Cloudflare verified the bot", () => {
		expect(screenEvent(pageview(chrome), read({ headlessHints: true }))).toEqual({
			reasons: ["client_hints_headless"],
			certain: true,
			labelled: false,
		});
		expect(
			screenEvent(pageview(chrome), read({ cloudflare: { score: 1, verifiedBot: true } })),
		).toMatchObject({
			reasons: ["cloudflare_verified_bot", "cloudflare_automated"],
			certain: true,
		});
	});

	it("are not read from a site's own server, nor from a proxy over the internet", () => {
		const bare = {
			acceptLanguage: false,
			secFetch: false,
			network: AWS,
			headlessHints: true,
			cloudflare: { score: 1, verifiedBot: true },
		};
		expect(screenEvent(pageview(chrome), read({ ...bare, visitor: false }))).toBeNull();
		expect(screenEvent(pageview(chrome), read({ ...bare, forwarded: true }))).toBeNull();
	});

	it("leave out Cloudflare's score of a corporate proxy", () => {
		expect(
			screenEvent(
				pageview(chrome),
				read({
					cloudflare: { score: 1, verifiedBot: false, corporateProxy: true },
					acceptLanguage: false,
					network: AWS,
				}),
			),
		).toBeNull();
	});
});

describe("reading a request", () => {
	const request = (headers: Record<string, string>) =>
		new Request("https://ingest.example.test/posthog/e/", { method: "POST", headers });

	it("reads its headers, and a proxy before Cloudflare", () => {
		const direct = botRequestOf(
			request({
				"user-agent": "UA",
				"accept-language": "en-US,en;q=0.9",
				"sec-fetch-mode": "cors",
				"sec-ch-ua": '"Chromium";v="143", "Google Chrome";v="143"',
				"cf-connecting-ip": "203.0.113.9",
				"x-forwarded-for": "203.0.113.9",
				"cf-ipcountry": "de",
			}),
			true,
			HOME,
			null,
		);
		expect(direct).toEqual({
			visitor: true,
			forwarded: false,
			userAgent: "UA",
			headlessHints: false,
			acceptLanguage: true,
			secFetch: true,
			network: HOME,
			cloudflare: null,
			country: "DE",
		});
		const proxied = botRequestOf(
			request({
				"sec-ch-ua": '"HeadlessChrome";v="120"',
				"cf-connecting-ip": "198.51.100.1",
				"x-forwarded-for": "203.0.113.9, 198.51.100.1",
				"cf-ipcountry": "T1",
			}),
			true,
			null,
			null,
		);
		expect(proxied).toMatchObject({
			forwarded: true,
			headlessHints: true,
			acceptLanguage: false,
			secFetch: false,
			userAgent: null,
			country: null,
		});
		expect(
			botRequestOf(
				request({ "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "203.0.113.9" }),
				true,
				null,
				null,
			).forwarded,
		).toBe(true);
		expect(botRequestOf(request({}), true, null, null).forwarded).toBe(false);
	});

	it("reads no more of its user agent than a client sends of one", () => {
		const long = `${PEOPLE["Chrome, Windows"]} ${"Chrome/100.".repeat(22_728)}`;
		const read = botRequestOf(request({ "user-agent": long }), true, HOME, null);
		expect(read.userAgent).toBe(cutUserAgent(long));
		expect(read.userAgent).toBe(`${long.slice(0, 997)}...`);
		// One a browser sends is whole.
		const person = PEOPLE["Safari, iPhone"];
		expect(botRequestOf(request({ "user-agent": person }), true, HOME, null).userAgent).toBe(
			person,
		);
	});

	it("reads Cloudflare's verdict where the zone has Bot Management", () => {
		expect(cloudflareVerdictOf({ botManagement: { score: 1, verifiedBot: false } })).toEqual({
			score: 1,
			verifiedBot: false,
		});
		expect(
			cloudflareVerdictOf({
				botManagement: { score: 87, verifiedBot: true, corporateProxy: false },
			}),
		).toEqual({ score: 87, verifiedBot: true, corporateProxy: false });
		// A verified bot's category, from `cf` or as a site's Worker passed it on.
		expect(
			cloudflareVerdictOf({
				verifiedBotCategory: "Search Engine Crawler",
				botManagement: { score: 1, verifiedBot: true },
			}),
		).toEqual({ score: 1, verifiedBot: true, category: "Search Engine Crawler" });
		expect(
			cloudflareVerdictOf({
				botManagement: { score: 1, verifiedBot: true, verifiedBotCategory: "AI Crawler" },
			}),
		).toEqual({ score: 1, verifiedBot: true, category: "AI Crawler" });
		// None for a bot Cloudflare did not verify.
		expect(
			cloudflareVerdictOf({
				verifiedBotCategory: "Search Engine Crawler",
				botManagement: { score: 1, verifiedBot: false },
			}),
		).toEqual({ score: 1, verifiedBot: false });
		// No score is none: 0 is Cloudflare's "not computed".
		expect(cloudflareVerdictOf({ botManagement: { score: 0, verifiedBot: false } })).toBeNull();
		expect(cloudflareVerdictOf({ asn: 7922 })).toBeNull();
		expect(cloudflareVerdictOf(undefined)).toBeNull();
	});
});

describe("a datacenter network", () => {
	it("is a cloud's or a host's, never a relay built for people", () => {
		expect(isDatacenterNetwork(AWS)).toBe(true);
		expect(isDatacenterNetwork({ asn: 24940, asOrganization: "Hetzner Online GmbH" })).toBe(true);
		expect(isDatacenterNetwork({ asn: 999_999, asOrganization: "Example Hosting Ltd" })).toBe(true);
		for (const relay of [
			{ asn: 36183, asOrganization: "Akamai Technologies, Inc." },
			{ asn: 13335, asOrganization: "Cloudflare, Inc." },
			{ asn: 54113, asOrganization: "Fastly, Inc." },
			{ asn: 15169, asOrganization: "Google LLC" },
			{ asn: 62371, asOrganization: "Proton AG" },
			{ asn: 22616, asOrganization: "ZSCALER, INC." },
			{ asn: 999_998, asOrganization: "Example VPN Ltd" },
			{ asn: 999_997, asOrganization: "Example Proxy Services" },
			HOME,
			{ asn: 21928, asOrganization: "T-Mobile USA, Inc." },
		]) {
			expect(isDatacenterNetwork(relay), relay.asOrganization).toBe(false);
		}
		expect(isDatacenterNetwork(null)).toBe(false);
	});
});

describe("a marked event", () => {
	it("says it is a bot's and why, its page view as PostHog's SDKs mark a bot's", () => {
		const wire = { event: "$pageview", uuid: "u", properties: { $lib: "web", $host: "a.test" } };
		expect(markedEvent(wire, ["datacenter", "no_accept_language", "no_sec_fetch"])).toEqual({
			event: "$bot_pageview",
			uuid: "u",
			properties: {
				$lib: "web",
				$host: "a.test",
				$browser_type: "bot",
				$bot_reason: "datacenter,no_accept_language,no_sec_fetch",
			},
		});
		expect(markedEvent({ event: "$autocapture" }, ["ua_impossible"])).toEqual({
			event: "$autocapture",
			properties: { $browser_type: "bot", $bot_reason: "ua_impossible" },
		});
		// The event it was given is left as it was.
		expect(wire.event).toBe("$pageview");
	});
});
