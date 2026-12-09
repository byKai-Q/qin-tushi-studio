/** 浏览器提示词和后端协议校验共用的渠道格式。 */
export const CLOUD_MEDIA_PROTOCOL_FORMAT = 'qin-cloud-media-protocol';

export const CLOUD_MEDIA_TEMPLATE_VARIABLES = Object.freeze([
    'prompt', 'model', 'width', 'height', 'size', 'aspect_ratio', 'resolution', 'duration', 'seed', 'fps',
    'reference_url', 'reference_urls', 'reference_data_url', 'reference_data_urls', 'reference_base64', 'reference_base64s',
    'first_frame_url', 'first_frame_data_url', 'first_frame_base64', 'last_frame_url', 'last_frame_data_url', 'last_frame_base64',
    'reference_video_url', 'reference_video_urls', 'reference_video_data_url', 'reference_video_data_urls',
    'reference_video_base64', 'reference_video_base64s',
]);

export const CLOUD_MEDIA_PROTOCOL_CONVERSION_PROMPT = `请根据我随后提供的 API 文档，生成可导入 Qin 图视工作室的云端渠道协议。只输出一个合法 JSON 对象，format 固定为 "${CLOUD_MEDIA_PROTOCOL_FORMAT}"，version 为 1。
必填字段为 name、kind（image 或 video）、baseUrl（不含查询或凭据）、auth（type 使用 none、bearer 或 header，header 模式还填请求头名称）、submit（path 和 body）、result。端点路径须为以 / 开头的同源相对路径，拼接在 Base URL 的已有前缀后。例如 https://demo.invalid/v1 与 /images 拼为 https://demo.invalid/v1/images。提交使用 POST，路径可用 {{model}}。submit.encoding 可选 json、form（application/x-www-form-urlencoded）或 multipart。后两种编码的数组按多个同名字段发送，multipart 的图片 Data URL 会作为文件发送。
根据文档映射 result 的 urlPath、base64Path、dataUrlPath，或用 binary:true 表示直接返回图片或视频字节。异步时可用 downloadPath 从同源取回二进制成品，允许变量 {{model}}、{{task_id}}、{{file_id}}，fileIdPath 指向返回的文件 ID。可选 mimeTypePath、mimeType、statusPath、successStatuses、failedStatuses、errorPath。字段路径可写 data.items.0.url。提交有独立响应格式时可用 submit.result。
异步接口添加 poll，填 path、method（GET 或 POST）、taskIdPath（提交响应中的 ID）、statusPath（查询响应中的状态）、successStatuses、failedStatuses，可选 errorPath、intervalMs、timeoutMs。路径或 POST JSON body 必须出现 {{task_id}}。供应商有模型列表接口时可添加 models（path、listPath，可选 idPath、labelPath）。
body 使用文档原字段名，可用 {{${CLOUD_MEDIA_TEMPLATE_VARIABLES.join('}}、{{')}}}。完整占位保留数组和数字类型。sizing.mode 可用 none、ratio、pixels、resolution。填写文档已确认的 ratios、ratioMap、sizeTemplate、resolutions、defaultResolution。只支持比例时使用 ratio 或 resolution 模式，并在 body 引用 {{aspect_ratio}}，由工作室匹配画布比例。参考能力可填 references.images、firstFrame、lastFrame、videos（none、url、data_url）和 maxImages、maxVideos，且在 submit.body 引用对应变量。data_url 能力也可用纯 Base64 变量。多素材使用数组变量，需要将每条素材包装成对象时，可写 {"$map":"reference_video_urls","$item":{"type":"video","url":"{{item}}"}}。若尾帧必须提供首帧，声明 references.lastFrameNeedsFirst:true；关键帧与参考素材模式互斥时，声明 references.exclusiveFrameReferences:true。
最小结构示例仅演示格式，生成时请换成文档给出的值：
{"format":"${CLOUD_MEDIA_PROTOCOL_FORMAT}","version":1,"name":"图片渠道","kind":"image","baseUrl":"https://demo.invalid/v1","auth":{"type":"bearer"},"submit":{"path":"/images","body":{"prompt":"{{prompt}}"}},"result":{"urlPath":"data.0.url"}}
若文档只提供 SSE 对话流、厂商专用签名或其他无法表达的鉴权，请判断工作室是否已有对应内置档案，并说明缺失能力。
用 sources 记录文档地址或章节。请按文档填写，不要编造字段、接口、状态、分辨率、认证方式或模型列表。配置里勿填真实密钥、密码、令牌、签名、脚本和本地文件路径。缺少必填字段依据时，先指出需要补哪一段文档。`;
