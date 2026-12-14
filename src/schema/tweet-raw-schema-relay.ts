import { z } from 'zod';

/**
 * X 新版（Relay）网页端的帖子原始数据模型，蛇形命名，2026-12-14 起出现。
 *
 * 仅供 `scripts/verify-tweet-raw-schema-coverage.ts` 感知字段增减，运行时代码不使用。
 * 旧版网页端的模型见 `tweet-raw-schema.ts`。
 *
 * 约定：
 * 1. 全部使用 `z.strictObject`，未建模的字段会让校验失败。
 * 2. 字段必填 ⇔ 在 2026-12-14 全部样本的该对象里都出现；否则可选。
 * 3. 同一对象在不同上下文里会以精简片段出现（个人页媒体网格、引用的引用、
 *    裸引用 `{__typename, core, id, rest_id}`），因此精简片段共用同一个模型，
 *    仅 `__typename` 与 `id` 必填。
 * 4. 样本里始终为空的数组建模为 `z.array(z.never())`：一旦 X 开始填充就会报错。
 * 5. 只有 `ArticleBlock.data`、`entity_ranges`、`entity_map` 是开放结构（`z.unknown()`）。
 */

/** 样本中始终为空的数组；X 一旦开始填充内容，校验会失败。 */
const EmptyArraySchema = z.array(z.never());

/** 仅有 `indices` 的实体区间。 */
const IndicesSchema = z.array(z.number());

//#region 富文本、实体

/** 富文本里的 URL 引用。 */
export const RelayTimelineUrlSchema = z.strictObject({
  __typename: z.literal('TimelineUrl'),
  url: z.string(),
});

/** 富文本里的 @ 提及引用。 */
export const RelayTimelineRichTextMentionSchema = z.strictObject({
  __typename: z.literal('TimelineRichTextMention'),
  screen_name: z.string(),
});

/** 富文本实体：按字符区间引用 URL 或提及。 */
export const RelayRichTextEntitySchema = z.strictObject({
  from_index: z.number(),
  ref: z.union([RelayTimelineUrlSchema, RelayTimelineRichTextMentionSchema]),
  to_index: z.number(),
});

/** 带实体引用的富文本（社区笔记摘要、认证标签说明等）。 */
export const RelayTimelineRichTextSchema = z.strictObject({
  __typename: z.literal('TimelineRichText').optional(),
  entities: z.array(RelayRichTextEntitySchema),
  text: z.string(),
});

/** 插页提示里的文本（实体数组在样本中始终为空）。 */
export const RelayInterstitialTextSchema = z.strictObject({
  entities: z.array(RelayRichTextEntitySchema),
  rtl: z.boolean().optional(),
  text: z.string(),
});

/** 话题标签。 */
export const RelayHashtagEntitySchema = z.strictObject({
  indices: IndicesSchema,
  text: z.string(),
});

/** 股票代码标签。 */
export const RelayCashtagEntitySchema = z.strictObject({
  indices: IndicesSchema,
  tag: z.strictObject({
    id: z.string(),
    info: z.strictObject({
      info: z.strictObject({
        ticker: z.string(),
      }),
    }),
  }),
  text: z.string(),
});

/** 链接实体；精简片段与 Grok 翻译里不带 `__typename`。 */
export const RelayUrlEntitySchema = z.strictObject({
  __typename: z.literal('UrlsEntity').optional(),
  display_url: z.string(),
  expanded_url: z.string().optional(),
  indices: IndicesSchema,
  url: z.string(),
});

/** 帖子里的 @ 提及。 */
export const RelayMentionEntitySchema = z.strictObject({
  id_str: z.string(),
  indices: IndicesSchema,
  screen_name: z.string(),
});

/** 简介里的 @ 提及。 */
export const RelayBioMentionSchema = z.strictObject({
  indices: IndicesSchema,
  is_unmentioned: z.boolean(),
  screen_name: z.string(),
});

//#endregion

//#region Grok

/** Grok 翻译结果；`data` 仅在可翻译时出现。 */
export const RelayGrokTranslateResponseSchema = z.strictObject({
  __typename: z.literal('ApiGrokTranslateResponse'),
  data: z.strictObject({
    associated_data: z.strictObject({}).optional(),
    entities: z.strictObject({
      hashtags: z.array(RelayHashtagEntitySchema),
      symbols: EmptyArraySchema,
      timestamps: EmptyArraySchema,
      urls: z.array(RelayUrlEntitySchema),
      user_mentions: EmptyArraySchema,
    }),
    preview_translation: z.string().optional(),
    source_language: z.string(),
    translation: z.string(),
  }).optional(),
  is_available: z.boolean(),
});

/** Grok 注释。 */
export const RelayGrokAnnotationsSchema = z.strictObject({
  is_image_editable_by_grok: z.boolean().optional(),
});

/** Grok 分享附件；样本里的条目都是空对象。 */
export const RelayGrokShareAttachmentSchema = z.strictObject({
  items: z.array(z.strictObject({})),
});

//#endregion

//#region 用户

/** 认证标签（企业附属、官方等）。 */
export const RelayUserLabelSchema = z.strictObject({
  badge: z.strictObject({ url: z.string() }).optional(),
  description: z.string().optional(),
  long_description: RelayTimelineRichTextSchema.optional(),
  url: z.strictObject({ url: z.string() }).optional(),
  user_label_display_type: z.string().optional(),
  user_label_type: z.string(),
});

/** 用户节点。裸引用只有 `__typename` + `id`（+ `rest_id`、`core`）。 */
export const RelayUserSchema = z.strictObject({
  __typename: z.literal('User'),
  id: z.string(),
  rest_id: z.string().optional(),
  avatar: z.strictObject({
    image_url: z.string(),
  }).optional(),
  core: z.strictObject({
    name: z.string().optional(),
    screen_name: z.string(),
  }).optional(),
  follow_request_sent: z.boolean().optional(),
  identity_profile_labels_highlighted_label: z.strictObject({
    label: RelayUserLabelSchema.optional(),
  }).optional(),
  is_followed_by: z.boolean().optional(),
  is_following: z.boolean().optional(),
  legacy: z.strictObject({
    notifications: z.boolean(),
  }).optional(),
  location: z.strictObject({
    location: z.string(),
  }).optional(),
  parody_commentary_fan_label: z.string().optional(),
  pinned_items: z.strictObject({
    tweet_ids_str: z.array(z.string()).optional(),
  }).optional(),
  privacy: z.strictObject({
    protected: z.boolean(),
  }).optional(),
  professional: z.strictObject({
    id: z.string(),
    rest_id: z.string(),
  }).optional(),
  profile_bio: z.strictObject({
    description: z.string(),
    entities: z.strictObject({
      description: z.strictObject({
        urls: z.array(RelayUrlEntitySchema).optional(),
        user_mentions: z.array(RelayBioMentionSchema).optional(),
      }),
    }).optional(),
  }).optional(),
  profile_image_shape: z.string().optional(),
  relationship_counts: z.strictObject({
    followers: z.number(),
    following: z.number(),
  }).optional(),
  relationship_perspectives: z.strictObject({
    blocked_by: z.boolean().optional(),
    blocking: z.boolean().optional(),
    dm_blocked_by: z.boolean().optional(),
    dm_blocking: z.boolean().optional(),
    followed_by: z.boolean(),
    following: z.boolean(),
    muting: z.boolean().optional(),
  }).optional(),
  super_follow_eligible: z.boolean().optional(),
  super_followed_by: z.boolean().optional(),
  super_following: z.boolean().optional(),
  tweet_counts: z.strictObject({
    tweets: z.number(),
  }).optional(),
  verification: z.strictObject({
    is_blue_verified: z.boolean(),
    verified_type: z.string().optional(),
  }).optional(),
});

/** 不可用用户（例如被回复者已被封锁）。 */
export const RelayUserUnavailableSchema = z.strictObject({
  __typename: z.literal('UserUnavailable'),
});

/** `user_results` 容器；`rest_id` 在部分位置缺失。 */
export const RelayUserResultsSchema = z.strictObject({
  id: z.string(),
  rest_id: z.string().optional(),
  result: z.union([RelayUserSchema, RelayUserUnavailableSchema]),
});

//#endregion

//#region 媒体

/** 视频变体。 */
export const RelayVideoVariantSchema = z.strictObject({
  bitrate: z.number().optional(),
  content_type: z.string(),
  url: z.string(),
});

/** 媒体上的用户标签。 */
export const RelayMediaTagSchema = z.strictObject({
  __typename: z.literal('ApiMediaEntityTag'),
  name: z.string(),
  screen_name: z.string(),
  type: z.string(),
  user_id: z.string(),
});

/** 敏感媒体警告。 */
export const RelaySensitiveMediaWarningSchema = z.strictObject({
  __typename: z.literal('SensitiveMediaWarning'),
  adult_content: z.boolean().optional(),
  graphic_violence: z.boolean().optional(),
  other: z.boolean().optional(),
});

/**
 * 媒体实体。个人页媒体网格与被引帖子的精简片段缺少
 * `__typename`、`expanded_url`、`ext_media_availability`、`ext_playlists`，
 * 部分还缺 `indices`。
 */
export const RelayMediaEntitySchema = z.strictObject({
  __typename: z.literal('ApiMediaEntity').optional(),
  additional_media_info: z.strictObject({
    description: z.string().optional(),
    monetizable: z.boolean(),
    title: z.string().optional(),
  }).optional(),
  allow_download_status: z.strictObject({
    allow_download: z.boolean().optional(),
  }).optional(),
  expanded_url: z.string().optional(),
  ext_alt_text: z.string().optional(),
  ext_media_availability: z.strictObject({
    status: z.string(),
  }).optional(),
  ext_playlists: EmptyArraySchema.optional(),
  features: z.strictObject({
    all: z.strictObject({
      tags: z.array(RelayMediaTagSchema),
    }).optional(),
  }).optional(),
  id_str: z.string(),
  indices: IndicesSchema.optional(),
  media_url_https: z.string(),
  native_editor_info: z.strictObject({
    edited_with_native_editor: z.boolean(),
  }).optional(),
  original_info: z.strictObject({
    height: z.number(),
    width: z.number(),
  }),
  sensitive_media_warning: RelaySensitiveMediaWarningSchema.optional(),
  source_status_id_str: z.string().optional(),
  get source_user_results() {
    return RelayUserResultsSchema.optional();
  },
  type: z.string(),
  video_info: z.strictObject({
    duration_millis: z.number().optional(),
    variants: z.array(RelayVideoVariantSchema),
  }).optional(),
});

/** 图片的主色板。 */
export const RelayImageColorInfoSchema = z.strictObject({
  palette: z.array(z.strictObject({
    percentage: z.number(),
    rgb: z.strictObject({
      blue: z.number(),
      green: z.number(),
      red: z.number(),
    }),
  })),
});

/** 文章封面图。 */
export const RelayApiImageSchema = z.strictObject({
  __typename: z.literal('ApiImage'),
  color_info: RelayImageColorInfoSchema.optional(),
  original_img_height: z.number(),
  original_img_url: z.string(),
  original_img_width: z.number(),
});

/** 文章封面媒体。 */
export const RelayApiMediaSchema = z.strictObject({
  __typename: z.literal('ApiMedia'),
  id: z.string(),
  media_id: z.string().optional(),
  media_info: RelayApiImageSchema,
});

/** 文章正文里引用的媒体（仅有 id）。 */
export const RelayApiMediaResultsSchema = z.strictObject({
  __typename: z.literal('ApiMediaResults'),
  id: z.string(),
});

//#endregion

//#region 卡片、文章、笔记

/** 卡片绑定值。 */
export const RelayCardBindingValueSchema = z.strictObject({
  boolean_value: z.boolean().optional(),
  image_value: z.strictObject({
    alt: z.string().optional(),
    height: z.number(),
    url: z.string(),
    width: z.number(),
  }).optional(),
  string_value: z.string().optional(),
  type: z.string().optional(),
  user_value: z.strictObject({
    id_str: z.string(),
  }).optional(),
});

/** 旧式卡片载荷。 */
export const RelayLegacyCardSchema = z.strictObject({
  __typename: z.literal('LegacyCard').optional(),
  binding_values: z.array(z.strictObject({
    key: z.string(),
    value: RelayCardBindingValueSchema,
  })),
  name: z.string(),
  url: z.string(),
});

/** 卡片；精简片段不带 `__typename`，部分卡片没有 `legacy`。 */
export const RelayCardSchema = z.strictObject({
  __typename: z.literal('Card').optional(),
  id: z.string(),
  legacy: RelayLegacyCardSchema.optional(),
});

/** 文章正文块；`data` 随块类型变化，为开放结构。 */
export const RelayArticleBlockSchema = z.strictObject({
  data: z.record(z.string(), z.unknown()),
  entity_ranges: z.array(z.unknown()),
  inline_style_ranges: z.array(z.strictObject({
    length: z.number(),
    offset: z.number(),
    style: z.string(),
  })),
  key: z.string(),
  text: z.string(),
  type: z.string(),
});

/** 文章实体。精简片段只有 `__typename`、`id`、`title`。 */
export const RelayArticleSchema = z.strictObject({
  __isArticleResult: z.string().optional(),
  __typename: z.literal('ArticleEntity'),
  content_state: z.strictObject({
    blocks: z.array(RelayArticleBlockSchema),
    entity_map: z.array(z.unknown()),
  }).optional(),
  cover_media_results: z.strictObject({
    id: z.string(),
    result: RelayApiMediaSchema,
  }).optional(),
  id: z.string(),
  media_entities: EmptyArraySchema.optional(),
  media_entities_results: z.array(RelayApiMediaResultsSchema).optional(),
  metadata: z.strictObject({
    created_at_secs: z.number(),
    first_published_at_secs: z.number(),
    modified_at_secs: z.number(),
  }).optional(),
  plain_text: z.string().optional(),
  preview_text: z.string().optional(),
  rest_id: z.string().optional(),
  title: z.string(),
});

/** 帖子上的文章引用。 */
export const RelayTweetArticleSchema = z.strictObject({
  __typename: z.literal('ArticleEntityData').optional(),
  article_results: z.strictObject({
    id: z.string(),
    result: RelayArticleSchema,
  }),
});

/** 长文（note tweet）。 */
export const RelayNoteTweetSchema = z.strictObject({
  __typename: z.literal('NoteTweet'),
  entity_set: z.strictObject({
    hashtags: z.array(RelayHashtagEntitySchema),
    smarttags: EmptyArraySchema.optional(),
    symbols: z.array(RelayCashtagEntitySchema),
    timestamps: EmptyArraySchema.optional(),
    urls: z.array(RelayUrlEntitySchema),
    user_mentions: z.array(RelayMentionEntitySchema),
  }),
  id: z.string(),
  richtext: z.strictObject({
    richtext_tags: EmptyArraySchema,
  }).optional(),
  text: z.string(),
});

//#endregion

//#region 可见性、披露、社区笔记

/** 社区笔记入口。 */
export const RelayBirdwatchPivotSchema = z.strictObject({
  __typename: z.literal('BirdwatchPivot'),
  call_to_action: z.strictObject({
    __typename: z.literal('BirdwatchPivotCallToAction'),
    destination_url: z.string(),
    prompt: z.string(),
    title: z.string(),
  }),
  destination_url: z.string(),
  footer: z.strictObject({
    entities: z.array(RelayRichTextEntitySchema),
    text: z.string(),
  }),
  footer_icon_type: z.string(),
  icon_type: z.string(),
  note: z.strictObject({
    grok_translated_community_note_with_availability: RelayGrokTranslateResponseSchema,
    id: z.string(),
    language: z.string(),
    rest_id: z.string(),
    summary: RelayTimelineRichTextSchema,
  }),
  shorttitle: z.string(),
  subtitle: RelayTimelineRichTextSchema,
  title: z.string(),
  visual_style: z.string(),
});

/** 内容披露（广告、AI 生成）。 */
export const RelayContentDisclosureSchema = z.strictObject({
  __typename: z.literal('ContentDisclosure').optional(),
  advertising_disclosure: z.strictObject({
    is_paid_promotion: z.boolean(),
  }).optional(),
  ai_generated_disclosure: z.strictObject({
    ai_generated_detection_source: z.string().optional(),
    can_edit: z.boolean().optional(),
    has_ai_generated_media: z.boolean(),
  }).optional(),
});

/** 初版编辑信息；嵌套在 `EditControlEdit` 里时不带 `__typename`。 */
export const RelayEditControlInitialSchema = z.strictObject({
  __typename: z.literal('EditControlInitial').optional(),
  edit_tweet_ids: z.array(z.string()),
  editable_until_msecs: z.string().optional(),
  edits_remaining: z.string().optional(),
  is_edit_eligible: z.boolean().optional(),
});

/** 编辑后版本的编辑信息。 */
export const RelayEditControlEditSchema = z.strictObject({
  __typename: z.literal('EditControlEdit'),
  edit_control_initial: RelayEditControlInitialSchema,
});

/** 受限互动的提示。 */
export const RelayLimitedActionPromptSchema = z.strictObject({
  __typename: z.literal('CtaLimitedActionPrompt'),
  cta_type: z.string(),
  headline: z.strictObject({
    entities: z.array(RelayRichTextEntitySchema),
    text: z.string(),
  }),
  subtext: z.strictObject({
    entities: z.array(RelayRichTextEntitySchema),
    text: z.string(),
  }),
});

/** 敏感媒体的模糊插页。 */
export const RelayBlurredImageInterstitialSchema = z.strictObject({
  __typename: z.literal('BlurredImageInterstitial').optional(),
  text: RelayInterstitialTextSchema,
  title: RelayInterstitialTextSchema,
});

/** 帖子级插页（例如已隐藏的回复）。 */
export const RelayContextualTweetInterstitialSchema = z.strictObject({
  __typename: z.literal('ContextualTweetInterstitial'),
  reveal_text: RelayInterstitialTextSchema.optional(),
  text: RelayInterstitialTextSchema.optional(),
});

//#endregion

//#region 帖子

/** 计数；`bookmark_count` 在精简片段里缺失。 */
export const RelayTweetCountsSchema = z.strictObject({
  bookmark_count: z.number().optional(),
  favorite_count: z.number(),
  quote_count: z.number(),
  reply_count: z.number(),
  retweet_count: z.number(),
});

/**
 * 帖子节点。
 *
 * 完整形态在 `legacy` 里只留 `conversation_id_str`、`lang`、`possibly_sensitive`、
 * `quoted_status_permalink`、`retweeted_status_results` 和一个只含 `expanded_url` 的
 * `entities.media` 占位。精简片段（引用的引用、个人页媒体网格、裸引用）缺少多数字段，
 * 所以仅 `__typename`（`TweetWithVisibilityResults.tweet` 里缺失）、`core`、`id` 必填。
 */
export const RelayTweetSchema = z.strictObject({
  __isTweetResult: z.string().optional(),
  __typename: z.literal('Tweet').optional(),
  get article() {
    return RelayTweetArticleSchema.optional();
  },
  birdwatch_pivot: RelayBirdwatchPivotSchema.optional(),
  card: RelayCardSchema.optional(),
  cashtag_attachments: z.array(z.strictObject({
    __typename: z.literal('CashtagAttachment'),
    rest_id: z.string(),
  })).optional(),
  content_disclosure: RelayContentDisclosureSchema.optional(),
  conversation_muted: z.boolean().optional(),
  core: z.strictObject({
    user_results: RelayUserResultsSchema,
  }),
  counts: RelayTweetCountsSchema.optional(),
  details: z.strictObject({
    cashtag_entities: z.array(RelayCashtagEntitySchema).optional(),
    conversation_control: z.strictObject({
      policy: z.string(),
    }).optional(),
    created_at_ms: z.number().optional(),
    display_text_range: IndicesSchema.optional(),
    full_text: z.string(),
    hashtag_entities: z.array(RelayHashtagEntitySchema).optional(),
    smarttags: EmptyArraySchema.optional(),
  }).optional(),
  edit_control: z.union([RelayEditControlInitialSchema, RelayEditControlEditSchema]).optional(),
  grok_analysis_button: z.boolean().optional(),
  grok_annotations: RelayGrokAnnotationsSchema.optional(),
  grok_share_attachment: RelayGrokShareAttachmentSchema.optional(),
  grok_translated_post_with_availability: RelayGrokTranslateResponseSchema.optional(),
  id: z.string(),
  is_translatable: z.boolean().optional(),
  legacy: z.strictObject({
    conversation_id_str: z.string().optional(),
    entities: z.strictObject({
      media: z.array(z.strictObject({
        expanded_url: z.string(),
      })).optional(),
      urls: z.array(z.strictObject({
        expanded_url: z.string().optional(),
      })).optional(),
    }).optional(),
    lang: z.string().optional(),
    possibly_sensitive: z.boolean().optional(),
    quoted_status_permalink: z.strictObject({
      expanded: z.string(),
    }).optional(),
    get retweeted_status_results() {
      return RelayTweetResultsSchema.optional();
    },
  }).optional(),
  media_entities2: z.array(RelayMediaEntitySchema).optional(),
  mention_entities: z.array(RelayMentionEntitySchema).optional(),
  get nested_quoted_tweet_results() {
    return RelayTweetResultsSchema.optional();
  },
  note_tweet: z.strictObject({
    is_expandable: z.boolean(),
    note_tweet_results: z.strictObject({
      id: z.string(),
      result: RelayNoteTweetSchema,
    }),
  }).optional(),
  perspective: z.strictObject({
    bookmarked: z.boolean().optional(),
    favorited: z.boolean(),
    retweeted: z.boolean(),
  }).optional(),
  previous_counts: RelayTweetCountsSchema.optional(),
  quick_promote_eligibility: z.strictObject({
    eligibility: z.string(),
  }).optional(),
  get quoted_tweet_results() {
    return RelayTweetResultsSchema.optional();
  },
  get reply_to_results() {
    return RelayTweetResultsSchema.optional();
  },
  reply_to_user_results: RelayUserResultsSchema.optional(),
  rest_id: z.string().optional(),
  super_follows_conversation_user_results: z.strictObject({
    id: z.string(),
    result: RelayUserSchema,
  }).optional(),
  unmention_data: z.strictObject({
    hydrate: z.strictObject({
      unmentioned_users_results: z.array(z.strictObject({
        id: z.string(),
        rest_id: z.string(),
      })),
    }).optional(),
    id: z.string(),
  }).optional(),
  url_entities: z.array(RelayUrlEntitySchema).optional(),
  views: z.strictObject({
    count: z.string().optional(),
  }).optional(),
});

/** 带可见性限制的帖子包装；内层 `tweet` 不一定带 `__typename`。 */
export const RelayTweetWithVisibilityResultsSchema = z.strictObject({
  __isTweetResult: z.string().optional(),
  __typename: z.literal('TweetWithVisibilityResults'),
  limited_action_results: z.strictObject({
    limited_actions: z.array(z.strictObject({
      limited_action_type: z.string(),
      prompt: RelayLimitedActionPromptSchema,
    })),
  }).optional(),
  media_visibility_results: z.strictObject({
    blurred_image_interstitial: RelayBlurredImageInterstitialSchema,
  }).optional(),
  get tweet() {
    return RelayTweetSchema;
  },
  tweet_interstitial: RelayContextualTweetInterstitialSchema.optional(),
});

/** 不可用帖子（例如被屏蔽）。 */
export const RelayTweetUnavailableSchema = z.strictObject({
  __isTweetResult: z.string(),
  __typename: z.literal('TweetUnavailable'),
  unavailable_reason: z.string(),
});

/** 帖子结果联合；`TweetTombstone` 在新版样本中尚未出现，故不建模。 */
export const RelayTweetResultSchema = z.union([
  RelayTweetSchema,
  RelayTweetWithVisibilityResultsSchema,
  RelayTweetUnavailableSchema,
]);

/**
 * 帖子引用容器（`quoted_tweet_results`、`reply_to_results`、`retweeted_status_results` 等）。
 * 回复目标通常只有 `id` + `rest_id`，没有 `result`。
 */
export const RelayTweetResultsSchema = z.strictObject({
  __typename: z.literal('TweetResults').optional(),
  id: z.string(),
  rest_id: z.string(),
  get result() {
    return RelayTweetResultSchema.optional();
  },
});

//#endregion
