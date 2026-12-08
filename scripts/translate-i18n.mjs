/** 构建期翻译工具。仅接收已提取的静态界面英文文案，输出本地语言资源。 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const localeIds = ['ja', 'ko', 'es', 'ru', 'de', 'fr'];
const localeDir = path.resolve('public/js/locales');
const inputPath = process.argv[2] || 'scripts/i18n-keys.local.json';
const requested = process.argv.slice(3);
const locales = requested.length ? localeIds.filter(locale => requested.includes(locale)) : localeIds;
const keys = JSON.parse(await readFile(inputPath, 'utf8'));
if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string')) {
    throw new Error('界面文案清单须为英文字符串数组');
}
await mkdir(localeDir, { recursive: true });

// 专门校订短标签和项目常用术语，避免机器翻译误将分支解释为营业网点等含义。
// 语言顺序为日语、韩语、西班牙语、俄语、德语、法语。
const glossaryRows = [
    ['Qin Vision Studio', 'Qin Vision Studio', 'Qin Vision Studio', 'Qin Vision Studio', 'Qin Vision Studio', 'Qin Vision Studio', 'Qin Vision Studio'],
    ['Storyboard', '絵コンテ', '스토리보드', 'Guion gráfico', 'Раскадровка', 'Storyboard', 'Storyboard'],
    ['Shots', 'カット', '장면', 'Planos', 'Кадры', 'Szenen', 'Plans'],
    ['Create', '作成', '만들기', 'Crear', 'Создать', 'Erstellen', 'Créer'],
    ['Generate', '生成', '생성', 'Generar', 'Сгенерировать', 'Generieren', 'Générer'],
    ['Refine', '部分修正', '부분 보정', 'Retocar', 'Доработка', 'Verfeinern', 'Retoucher'],
    ['Video', '動画', '동영상', 'Vídeo', 'Видео', 'Video', 'Vidéo'],
    ['Tela Canvas', 'Tela キャンバス', 'Tela 캔버스', 'Lienzo Tela', 'Холст Tela', 'Tela-Leinwand', 'Canevas Tela'],
    ['Node Workshop', 'ノード工房', '노드 작업실', 'Taller de nodos', 'Мастерская узлов', 'Knotenwerkstatt', 'Atelier de nœuds'],
    ['Nodes', 'ノード', '노드', 'Nodos', 'Узлы', 'Knoten', 'Nœuds'],
    ['Gallery', 'ギャラリー', '갤러리', 'Galería', 'Галерея', 'Galerie', 'Galerie'],
    ['Asset', '素材', '미디어', 'Recurso multimedia', 'Медиаматериал', 'Medienressource', 'Ressource média'],
    ['Assets', '素材', '미디어', 'Recursos multimedia', 'Медиаматериалы', 'Medienressourcen', 'Ressources média'],
    ['Assets and references', '素材と参照', '미디어 및 참조', 'Recursos y referencias', 'Материалы и референсы', 'Medien und Referenzen', 'Médias et références'],
    ['Asset type', '素材の種類', '미디어 유형', 'Tipo de recurso', 'Тип материала', 'Medientyp', 'Type de média'],
    ['Reference assets', '参照素材', '참조 미디어', 'Recursos de referencia', 'Референсные материалы', 'Referenzmedien', 'Médias de référence'],
    ['Reference asset cache', '参照素材キャッシュ', '참조 미디어 캐시', 'Caché de referencias', 'Кэш референсов', 'Referenzmedien-Cache', 'Cache des médias de référence'],
    ['In memory', 'メモリ内', '메모리에 저장', 'En memoria RAM', 'В ОЗУ', 'Im Arbeitsspeicher', 'En mémoire vive'],
    [' · In memory', ' · メモリ内', ' · 메모리에 저장', ' · En memoria RAM', ' · В ОЗУ', ' · Im Arbeitsspeicher', ' · En mémoire vive'],
    ['In-memory output', 'メモリ内の出力', '메모리 내 출력', 'Resultado en RAM', 'Результат в ОЗУ', 'Ergebnis im Arbeitsspeicher', 'Résultat en mémoire vive'],
    [' · In-memory output', ' · メモリ内の出力', ' · 메모리 내 출력', ' · Resultado en RAM', ' · Результат в ОЗУ', ' · Ergebnis im Arbeitsspeicher', ' · Résultat en mémoire vive'],
    ['In-memory outputs', 'メモリ内の出力', '메모리 내 출력', 'Resultados en RAM', 'Результаты в ОЗУ', 'Ergebnisse im Arbeitsspeicher', 'Résultats en mémoire vive'],
    ['In-memory mode', 'メモリ内保存モード', '메모리 전용 모드', 'Modo de almacenamiento en RAM', 'Режим хранения в ОЗУ', 'Arbeitsspeicher-Modus', 'Mode mémoire vive'],
    ['In-memory mode enabled', 'メモリ内保存モードが有効', '메모리 전용 모드 활성화됨', 'Modo RAM activado', 'Режим хранения в ОЗУ включён', 'Arbeitsspeicher-Modus aktiviert', 'Mode mémoire vive activé'],
    ['In-memory output cleared', 'メモリ内の出力を消去しました', '메모리 내 출력 삭제됨', 'Resultado en RAM eliminado', 'Результат в ОЗУ удалён', 'Ergebnis aus dem Arbeitsspeicher gelöscht', 'Résultat en mémoire vive effacé'],
    ['In-memory output retention', 'メモリ内出力の保持数', '메모리 내 출력 보관', 'Retención de resultados en RAM', 'Хранение результатов в ОЗУ', 'Aufbewahrung von Ergebnissen im Arbeitsspeicher', 'Conservation des résultats en mémoire vive'],
    ['No in-memory outputs', 'メモリ内の出力がありません', '메모리 내 출력 없음', 'No hay resultados en RAM', 'Нет результатов в ОЗУ', 'Keine Ergebnisse im Arbeitsspeicher', 'Aucun résultat en mémoire vive'],
    ['Clear in-memory assets', 'メモリ内の素材を消去', '메모리 내 미디어 삭제', 'Borrar recursos de la RAM', 'Удалить материалы из ОЗУ', 'Medien aus dem Arbeitsspeicher löschen', 'Effacer les médias en mémoire vive'],
    [' · RAM disk free at startup: {{0}} MiB', ' · 起動時の RAM ディスク空き容量: {{0}} MiB', ' · 시작 시 RAM 디스크 여유 공간: {{0}} MiB', ' · Espacio libre en el disco RAM al iniciar: {{0}} MiB', ' · Свободно на RAM-диске при запуске: {{0}} МиБ', ' · Freier Platz auf der RAM-Disk beim Start: {{0}} MiB', ' · Espace libre du disque RAM au démarrage : {{0}} Mio'],
    [' · {{0}}/{{1}} outputs · {{2}} assets · {{3}}', ' · 出力 {{0}}/{{1}} · 素材 {{2}} · {{3}}', ' · 출력 {{0}}/{{1}}개 · 미디어 {{2}}개 · {{3}}', ' · {{0}}/{{1}} resultados · {{2}} recursos multimedia · {{3}}', ' · {{0}}/{{1}} результатов · {{2}} медиаматериалов · {{3}}', ' · {{0}}/{{1}} Ergebnisse · {{2}} Medien · {{3}}', ' · {{0}}/{{1}} résultats · {{2}} médias · {{3}}'],
    ['Workflows', 'ワークフロー', '워크플로', 'Flujos de trabajo', 'Рабочие процессы', 'Workflows', 'Flux de travail'],
    ['Flows', 'ワークフロー', '워크플로', 'Flujos', 'Процессы', 'Workflows', 'Flux'],
    ['Prompts', 'プロンプト', '프롬프트', 'Prompts', 'Промпты', 'Prompts', 'Prompts'],
    ['Prompt', 'プロンプト', '프롬프트', 'Prompt', 'Промпт', 'Prompt', 'Prompt'],
    ['References', '参照画像', '참조 이미지', 'Referencias', 'Референсы', 'Referenzen', 'Références'],
    ['Refs', '参照', '참조', 'Refs.', 'Реф.', 'Refs.', 'Réf.'],
    ['Connections', '接続', '연결', 'Conexiones', 'Подключения', 'Verbindungen', 'Connexions'],
    ['Connect', '接続', '연결', 'Conectar', 'Подключить', 'Verbinden', 'Connecter'],
    ['Language', '言語', '언어', 'Idioma', 'Язык', 'Sprache', 'Langue'],
    ['Language settings', '言語設定', '언어 설정', 'Configuración de idioma', 'Настройки языка', 'Spracheinstellungen', 'Paramètres de langue'],
    ['Display language', '表示言語', '표시 언어', 'Idioma de la interfaz', 'Язык интерфейса', 'Anzeigesprache', 'Langue de l’interface'],
    ['Settings', '設定', '설정', 'Ajustes', 'Настройки', 'Einstellungen', 'Paramètres'],
    ['More', 'その他', '더 보기', 'Más', 'Ещё', 'Mehr', 'Plus'],
    ['Tools', 'ツール', '도구', 'Herramientas', 'Инструменты', 'Werkzeuge', 'Outils'],
    ['Inspector', 'インスペクター', '인스펙터', 'Inspector', 'Инспектор', 'Inspektor', 'Inspecteur'],
    ['Task queue', 'タスクキュー', '작업 대기열', 'Cola de tareas', 'Очередь задач', 'Aufgabenwarteschlange', 'File d’attente des tâches'],
    ['Queue', 'キュー', '대기열', 'Cola', 'Очередь', 'Warteschlange', 'File d’attente'],
    ['Rendering', 'レンダリング中', '렌더링 중', 'Renderizando', 'Рендеринг', 'Wird gerendert', 'Rendu en cours'],
    ['Paused', '一時停止中', '일시 정지됨', 'En pausa', 'На паузе', 'Pausiert', 'En pause'],
    ['Queued', '待機中', '대기 중', 'En cola', 'В очереди', 'In Warteschlange', 'En attente'],
    ['Completed', '完了', '완료', 'Completado', 'Завершено', 'Abgeschlossen', 'Terminé'],
    ['Failed', '失敗', '실패', 'Fallido', 'Ошибка', 'Fehlgeschlagen', 'Échec'],
    ['Cancelled', 'キャンセル済み', '취소됨', 'Cancelado', 'Отменено', 'Abgebrochen', 'Annulé'],
    ['Cancel', 'キャンセル', '취소', 'Cancelar', 'Отмена', 'Abbrechen', 'Annuler'],
    ['Close', '閉じる', '닫기', 'Cerrar', 'Закрыть', 'Schließen', 'Fermer'],
    ['Save', '保存', '저장', 'Guardar', 'Сохранить', 'Speichern', 'Enregistrer'],
    ['Edit', '編集', '편집', 'Editar', 'Редактировать', 'Bearbeiten', 'Modifier'],
    ['Delete', '削除', '삭제', 'Eliminar', 'Удалить', 'Löschen', 'Supprimer'],
    ['Copy', 'コピー', '복사', 'Copiar', 'Копировать', 'Kopieren', 'Copier'],
    ['Rename', '名前を変更', '이름 바꾸기', 'Cambiar nombre', 'Переименовать', 'Umbenennen', 'Renommer'],
    ['Import', 'インポート', '가져오기', 'Importar', 'Импорт', 'Importieren', 'Importer'],
    ['Export', 'エクスポート', '내보내기', 'Exportar', 'Экспорт', 'Exportieren', 'Exporter'],
    ['Add', '追加', '추가', 'Añadir', 'Добавить', 'Hinzufügen', 'Ajouter'],
    ['New', '新規', '새로 만들기', 'Nuevo', 'Новый', 'Neu', 'Nouveau'],
    ['Reset', 'リセット', '초기화', 'Restablecer', 'Сбросить', 'Zurücksetzen', 'Réinitialiser'],
    ['Retry', '再試行', '다시 시도', 'Reintentar', 'Повторить', 'Erneut versuchen', 'Réessayer'],
    ['Stop', '停止', '중지', 'Detener', 'Остановить', 'Stoppen', 'Arrêter'],
    ['Pause', '一時停止', '일시 정지', 'Pausar', 'Приостановить', 'Pausieren', 'Mettre en pause'],
    ['Resume', '再開', '재개', 'Reanudar', 'Возобновить', 'Fortsetzen', 'Reprendre'],
    ['OK', 'OK', '확인', 'Aceptar', 'OK', 'OK', 'OK'],
    ['Yes', 'はい', '예', 'Sí', 'Да', 'Ja', 'Oui'],
    ['No', 'いいえ', '아니요', 'No', 'Нет', 'Nein', 'Non'],
    ['Sign in', 'ログイン', '로그인', 'Iniciar sesión', 'Войти', 'Anmelden', 'Se connecter'],
    ['Sign out', 'ログアウト', '로그아웃', 'Cerrar sesión', 'Выйти', 'Abmelden', 'Se déconnecter'],
    ['Register', '新規登録', '회원 가입', 'Registrarse', 'Регистрация', 'Registrieren', 'S’inscrire'],
    ['Username', 'ユーザー名', '사용자 이름', 'Usuario', 'Имя пользователя', 'Benutzername', 'Nom d’utilisateur'],
    ['Password', 'パスワード', '비밀번호', 'Contraseña', 'Пароль', 'Passwort', 'Mot de passe'],
    ['Display name', '表示名', '표시 이름', 'Nombre visible', 'Отображаемое имя', 'Anzeigename', 'Nom d’affichage'],
    ['Optional', '任意', '선택 사항', 'Opcional', 'Необязательно', 'Optional', 'Facultatif'],
    ['Image', '画像', '이미지', 'Imagen', 'Изображение', 'Bild', 'Image'],
    ['Images', '画像', '이미지', 'Imágenes', 'Изображения', 'Bilder', 'Images'],
    ['Audio', '音声', '오디오', 'Audio', 'Аудио', 'Audio', 'Audio'],
    ['Character', 'キャラクター', '캐릭터', 'Personaje', 'Персонаж', 'Figur', 'Personnage'],
    ['Character card', 'キャラクターカード', '캐릭터 카드', 'Ficha de personaje', 'Карточка персонажа', 'Charakterkarte', 'Fiche de personnage'],
    ['World book', '世界設定集', '세계관 책', 'Libro de mundo', 'Книга мира', 'Weltbuch', 'Livre du monde'],
    ['World Book', '世界設定集', '세계관 책', 'Libro de mundo', 'Книга мира', 'Weltbuch', 'Livre du monde'],
    ['Chat', 'チャット', '채팅', 'Chat', 'Чат', 'Chat', 'Discussion'],
    ['Conversation', '会話', '대화', 'Conversación', 'Диалог', 'Unterhaltung', 'Conversation'],
    ['Branch', '分岐', '분기', 'Rama', 'Ветка', 'Zweig', 'Branche'],
    ['Branches', '分岐', '분기', 'Ramas', 'Ветки', 'Zweige', 'Branches'],
    ['New branch', '新しい分岐', '새 분기', 'Nueva rama', 'Новая ветка', 'Neuer Zweig', 'Nouvelle branche'],
    ['Create branch', '分岐を作成', '분기 만들기', 'Crear rama', 'Создать ветку', 'Zweig erstellen', 'Créer une branche'],
    ['Branch from here', 'ここから分岐', '여기서 분기', 'Crear rama desde aquí', 'Создать ветку отсюда', 'Hier verzweigen', 'Créer une branche ici'],
    ['Create branch from here', 'ここから分岐を作成', '여기서 분기 만들기', 'Crear rama desde aquí', 'Создать ветку отсюда', 'Von hier aus verzweigen', 'Créer une branche ici'],
    ['Branch created. Switch back to the original chat in the character panel.', '分岐を作成しました。キャラクターパネルから元のチャットに戻れます。', '분기를 만들었습니다. 캐릭터 패널에서 원래 채팅으로 돌아갈 수 있습니다.', 'Rama creada. Puedes volver al chat original desde el panel de personajes.', 'Ветка создана. Вернуться к исходному чату можно на панели персонажа.', 'Zweig erstellt. Im Charakterfenster kannst du zum ursprünglichen Chat zurückwechseln.', 'Branche créée. Tu peux retrouver le chat d’origine dans le panneau des personnages.'],
    ['Failed to create branch: {{0}}', '分岐を作成できませんでした：{{0}}', '분기를 만들지 못했습니다: {{0}}', 'No se pudo crear la rama: {{0}}', 'Не удалось создать ветку: {{0}}', 'Zweig konnte nicht erstellt werden: {{0}}', 'Impossible de créer la branche : {{0}}'],
    ['Keep this chat and start a new branch from this message', 'このチャットを保持し、このメッセージから新しい分岐を開始します', '현재 채팅을 보존하고 이 메시지에서 새 분기를 시작합니다', 'Conserva este chat e inicia una nueva rama desde este mensaje', 'Сохрани этот чат и начни новую ветку с этого сообщения', 'Diesen Chat behalten und ab dieser Nachricht einen neuen Zweig starten', 'Conserver ce chat et démarrer une nouvelle branche à partir de ce message'],
    ['New conversation', '新しい会話', '새 대화', 'Nueva conversación', 'Новый диалог', 'Neue Unterhaltung', 'Nouvelle conversation'],
    ['AI partner', 'AI パートナー', 'AI 파트너', 'Asistente de IA', 'ИИ-помощник', 'KI-Partner', 'Assistant IA'],
    ['AI Partner', 'AI パートナー', 'AI 파트너', 'Asistente de IA', 'ИИ-помощник', 'KI-Partner', 'Assistant IA'],
    ['Appearance and themes', '外観とテーマ', '모양 및 테마', 'Apariencia y temas', 'Внешний вид и темы', 'Darstellung und Designs', 'Apparence et thèmes'],
    ['Quick start', 'クイックスタート', '빠른 시작', 'Inicio rápido', 'Быстрый старт', 'Schnellstart', 'Démarrage rapide'],
    ['Model', 'モデル', '모델', 'Modelo', 'Модель', 'Modell', 'Modèle'],
    ['Seed', 'シード', '시드', 'Semilla', 'Сид', 'Seed', 'Graine'],
    ['Sampler', 'サンプラー', '샘플러', 'Muestreador', 'Сэмплер', 'Sampler', 'Échantillonneur'],
    ['Scheduler', 'スケジューラー', '스케줄러', 'Planificador', 'Планировщик', 'Scheduler', 'Planificateur'],
    ['Denoise', 'ノイズ除去', '노이즈 제거', 'Reducción de ruido', 'Шумоподавление', 'Rauschunterdrückung', 'Débruitage'],
    ['Positive prompt', 'ポジティブプロンプト', '긍정 프롬프트', 'Prompt positivo', 'Позитивный промпт', 'Positiver Prompt', 'Prompt positif'],
    ['Negative prompt', 'ネガティブプロンプト', '부정 프롬프트', 'Prompt negativo', 'Негативный промпт', 'Negativer Prompt', 'Prompt négatif'],
    ['Default', 'デフォルト', '기본값', 'Predeterminado', 'По умолчанию', 'Standard', 'Par défaut'],
    ['Enabled', '有効', '활성화', 'Activado', 'Включено', 'Aktiviert', 'Activé'],
    ['Disabled', '無効', '비활성화', 'Desactivado', 'Выключено', 'Deaktiviert', 'Désactivé'],
    ['Enabled (true)', '有効 (true)', '활성화 (true)', 'Activado (true)', 'Включено (true)', 'Aktiviert (true)', 'Activé (true)'],
    ['Disabled (false)', '無効 (false)', '비활성화 (false)', 'Desactivado (false)', 'Выключено (false)', 'Deaktiviert (false)', 'Désactivé (false)'],
    ['/* Example: .qin-rp-prose { letter-spacing: 0.03em; } */', '/* 例: .qin-rp-prose { letter-spacing: 0.03em; } */', '/* 예: .qin-rp-prose { letter-spacing: 0.03em; } */', '/* Ejemplo: .qin-rp-prose { letter-spacing: 0.03em; } */', '/* Пример: .qin-rp-prose { letter-spacing: 0.03em; } */', '/* Beispiel: .qin-rp-prose { letter-spacing: 0.03em; } */', '/* Exemple : .qin-rp-prose { letter-spacing: 0.03em; } */'],
    ['Additional JSON parameters merged into the request (e.g. {"prompt_optimizer": true, "camerafixed": false})', 'リクエストに追加する JSON パラメータ (例: {"prompt_optimizer": true, "camerafixed": false})', '요청에 병합할 추가 JSON 매개변수(예: {"prompt_optimizer": true, "camerafixed": false})', 'Parámetros JSON adicionales que se incorporan a la solicitud (p. ej., {"prompt_optimizer": true, "camerafixed": false})', 'Дополнительные параметры JSON для запроса (например, {"prompt_optimizer": true, "camerafixed": false})', 'Zusätzliche JSON-Parameter für die Anfrage (z. B. {"prompt_optimizer": true, "camerafixed": false})', 'Paramètres JSON supplémentaires à fusionner avec la requête (p. ex. {"prompt_optimizer": true, "camerafixed": false})'],
    ['Additional JSON parameters merged into the request (e.g. {"watermark": false, "resolution": "2K"})', 'リクエストに追加する JSON パラメータ (例: {"watermark": false, "resolution": "2K"})', '요청에 병합할 추가 JSON 매개변수(예: {"watermark": false, "resolution": "2K"})', 'Parámetros JSON adicionales que se incorporan a la solicitud (p. ej., {"watermark": false, "resolution": "2K"})', 'Дополнительные параметры JSON для запроса (например, {"watermark": false, "resolution": "2K"})', 'Zusätzliche JSON-Parameter für die Anfrage (z. B. {"watermark": false, "resolution": "2K"})', 'Paramètres JSON supplémentaires à fusionner avec la requête (p. ex. {"watermark": false, "resolution": "2K"})'],
    ['Calls /v1beta/models/{model}:generateContent with responseModalities: ["TEXT","IMAGE"]. Supports multiple reference images.', '/v1beta/models/{model}:generateContent を responseModalities: ["TEXT","IMAGE"] で呼び出します。複数の参照画像に対応します。', 'responseModalities: ["TEXT","IMAGE"]로 /v1beta/models/{model}:generateContent를 호출합니다. 여러 참조 이미지를 지원합니다.', 'Llama a /v1beta/models/{model}:generateContent con responseModalities: ["TEXT","IMAGE"]. Admite varias imágenes de referencia.', 'Вызывает /v1beta/models/{model}:generateContent с responseModalities: ["TEXT","IMAGE"]. Поддерживает несколько референсных изображений.', 'Ruft /v1beta/models/{model}:generateContent mit responseModalities: ["TEXT","IMAGE"] auf. Unterstützt mehrere Referenzbilder.', 'Appelle /v1beta/models/{model}:generateContent avec responseModalities: ["TEXT","IMAGE"]. Prend en charge plusieurs images de référence.'],
    ['All', 'すべて', '전체', 'Todos', 'Все', 'Alle', 'Tous'],
    ['None', 'なし', '없음', 'Ninguno', 'Нет', 'Keine', 'Aucun'],
    ['Clear', 'クリア', '지우기', 'Limpiar', 'Очистить', 'Leeren', 'Effacer'],
    ['Search', '検索', '검색', 'Buscar', 'Поиск', 'Suchen', 'Rechercher'],
    ['Download', 'ダウンロード', '다운로드', 'Descargar', 'Скачать', 'Herunterladen', 'Télécharger'],
    ['Upload', 'アップロード', '업로드', 'Subir', 'Загрузить', 'Hochladen', 'Téléverser'],
    ['Preview', 'プレビュー', '미리보기', 'Vista previa', 'Предпросмотр', 'Vorschau', 'Aperçu'],
    ['Back', '戻る', '뒤로', 'Atrás', 'Назад', 'Zurück', 'Retour'],
    ['Next', '次へ', '다음', 'Siguiente', 'Далее', 'Weiter', 'Suivant'],
    ['Loading…', '読み込み中…', '불러오는 중…', 'Cargando…', 'Загрузка…', 'Wird geladen…', 'Chargement…'],
];

const localeGlossary = locale => new Map(glossaryRows.map(row => [row[0], row[localeIds.indexOf(locale) + 1]]));

// 保留模板变量、HTML 实体、技术名词和命令/路径参数；只发送可见静态文案。
const protectedPattern = /@[图圖](?:\d+|N|\{\{\d+\}\})|\bPicture\s*(?:\{\{\d+\}\}|N\b|\d+(?:[–.…-]+(?:\d+|N))?)|\{\{[^{}]+\}\}|\{[a-z][\w_]*\}|\$\d+|&(?:#\d+|#x[0-9a-f]+|[a-z][\w]+);|`[^`]*`|https?:\/\/[^\s<>"'，。]+|(?:\b[a-zA-Z]:\\|\b(?:data|public|server|models)\/|\/(?:dev|tmp|mnt|api|v\d+)\/)[^\s<>"'，。]+|(?<![\w-])\/[a-z][\w.-]*(?:\/[\w.{}-]+)+|(?<![\w-])--[\w-]+|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b(?:Qin Vision Studio|Qin|ComfyUI|NovelAI|MiniMax|OpenAI|GPT-Image(?:\s*\d+(?:\.\d+)?)?|Seedream(?:\s*\d+(?:\.\d+)?)?|Seedance(?:\s*\d+(?:\.\d+)?)?|Hailuo|Gemini|Nano Banana|Sora|Veo|Kling|Vidu|Mupixart|SillyTavern|Google|Tela|FL2VA|Ref2VA|MOSS(?:\s*V\d+)?|H3|SDXL|GPT|Flux|LoRA|VAE|CLIP|UNET|CFG|CUDA|VRAM|GPU|CPU|FPS|LLM|API|JSON|PNG|JPG|JPEG|WEBP|MP4|SSH|UUID|STLP|URL|HTML|SVG|HTTP|HTTPS|SSE|I2V|L2V|T2I|T2V|FP16|FP32|INT8|LAN|RAM|Ctrl|Esc)\b/gi;
const tagPattern = /<!--[\s\S]*?-->|<\/?[a-z][\w:-]*(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/gi;
const attributePattern = /\b(?:title|aria-label|aria-description|placeholder|alt)\s*=\s*(["'])(.*?)\1/gis;

function splitAttributes(source) {
    const parts = [];
    let offset = 0;
    for (const match of source.matchAll(attributePattern)) {
        const quote = match[1];
        const position = match.index + match[0].indexOf(quote) + 1;
        parts.push({ fixed: source.slice(offset, position) });
        parts.push({ text: match[2], quote });
        offset = position + match[2].length;
    }
    parts.push({ fixed: source.slice(offset) });
    return parts;
}

function splitMarkup(source) {
    if (/^\s*[\w-]+\s*=\s*["']/.test(source)) return splitAttributes(source);
    const parts = [];
    let offset = 0;
    for (const match of source.matchAll(tagPattern)) {
        if (offset < match.index) parts.push({ text: source.slice(offset, match.index) });
        parts.push(...splitAttributes(match[0]));
        offset = match.index + match[0].length;
    }
    if (offset < source.length) parts.push({ text: source.slice(offset) });
    return parts.length > 0 ? parts : [{ text: source }];
}

function prepareText(source) {
    const tokens = [];
    const value = source.replace(protectedPattern, match => {
        const index = tokens.push(match) - 1;
        return `⟦${95000 + index}⟧`;
    }).replace(/\basset library\b/gi, 'media library')
        .replace(/\bassets\b/gi, 'media files')
        .replace(/\basset\b/gi, 'media file')
        .replace(/\bin-memory mode\b/gi, 'RAM-only mode')
        .replace(/\bin-memory\b/gi, 'RAM-resident')
        .replace(/\bin memory\b/gi, 'in RAM');
    const prefix = value.match(/^\s*/)[0];
    const suffix = value.slice(prefix.length).match(/\s*$/)[0];
    const body = value.slice(prefix.length, value.length - suffix.length);
    return { body, prefix, suffix, tokens };
}

function validateTokens(body, tokens) {
    const ids = [...body.matchAll(/⟦\s*(\d+)\s*⟧/g)].map(match => Number(match[1]) - 95000);
    return ids.length === tokens.length && new Set(ids).size === tokens.length && ids.every(id => id >= 0 && id < tokens.length);
}

function restoreText(translated, prepared) {
    if (!validateTokens(translated, prepared.tokens)) throw new Error('受保护的标记有缺失或重复');
    return prepared.prefix + translated.replace(/⟦\s*(\d+)\s*⟧/g, (_, id) => prepared.tokens[Number(id) - 95000]) + prepared.suffix;
}

async function requestTranslation(locale, q) {
    const url = new URL('https://translate.googleapis.com/translate_a/single');
    url.search = new URLSearchParams({ client: 'gtx', sl: 'en', tl: locale, dt: 't', q });
    const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    const value = result[0]?.map(part => part[0] || '').join('');
    if (!value) throw new Error('空译文');
    return value;
}

function partition(items) {
    const batches = [];
    let current = [];
    let length = 0;
    for (const item of items) {
        const size = item.prepared.body.length + 18;
        if (current.length === 35 || length + size > 2600) {
            batches.push(current);
            current = [];
            length = 0;
        }
        current.push(item);
        length += size;
    }
    if (current.length) batches.push(current);
    return batches;
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function translateBatch(locale, items, translated, failures, attempt = 0) {
    try {
        const q = items.map((item, index) => `⟪${81000 + index}⟫ ${item.prepared.body}`).join('\n\n');
        const reply = await requestTranslation(locale, q);
        const matches = [...reply.matchAll(/⟪\s*(\d+)\s*⟫/g)];
        if (matches.length !== items.length || matches.some((match, index) => Number(match[1]) !== 81000 + index)) {
            throw new Error('批次边界不完整');
        }
        const retry = [];
        for (let index = 0; index < items.length; index++) {
            const item = items[index];
            const marker = matches[index];
            const end = matches[index + 1]?.index ?? reply.length;
            const value = reply.slice(marker.index + marker[0].length, end).trim();
            if (!value || !validateTokens(value, item.prepared.tokens)) retry.push(item);
            else translated.set(item.source, restoreText(value, item.prepared));
        }
        if (retry.length) {
            if (items.length === 1) throw new Error('保护标记校验失败');
            await Promise.all(retry.map(item => translateBatch(locale, [item], translated, failures)));
        }
    } catch (error) {
        if (attempt < 2) {
            await pause(500 * (attempt + 1));
            return translateBatch(locale, items, translated, failures, attempt + 1);
        }
        if (items.length > 1) {
            const middle = Math.ceil(items.length / 2);
            await translateBatch(locale, items.slice(0, middle), translated, failures);
            await translateBatch(locale, items.slice(middle), translated, failures);
            return;
        }
        const item = items[0];
        try {
            // 单条回退无批次分隔符，仍须验证保护标记。
            const value = await requestTranslation(locale, item.prepared.body);
            translated.set(item.source, restoreText(value.trim(), item.prepared));
        } catch (lastError) {
            failures.push({ source: item.source, error: lastError.message || error.message });
        }
    }
}

const jobs = [];
const plans = [];
const uniqueKeys = [...new Set(keys)].sort((a, b) => a.localeCompare(b, 'en'));

for (const locale of locales) {
    const file = path.join(localeDir, `${locale}.js`);
    const existing = await readFile(file, 'utf8').then(text => JSON.parse(text.replace(/^export default\s+/, '').replace(/;\s*$/, ''))).catch(() => ({}));
    const glossary = localeGlossary(locale);
    const translated = new Map();
    const parsed = new Map();
    const units = new Map();
    for (const key of uniqueKeys) {
        if (glossary.has(key) || Object.hasOwn(existing, key)) continue;
        const parts = splitMarkup(key);
        parsed.set(key, parts);
        for (const part of parts) {
            if (!Object.hasOwn(part, 'text') || units.has(part.text) || translated.has(part.text)) continue;
            const trimmed = part.text.trim();
            if (glossary.has(trimmed)) {
                translated.set(part.text, part.text.replace(trimmed, glossary.get(trimmed)));
                continue;
            }
            const prepared = prepareText(part.text);
            if (!/[a-zA-Z]/.test(prepared.body)) {
                translated.set(part.text, part.text);
                continue;
            }
            units.set(part.text, { source: part.text, prepared });
        }
    }
    const failures = [];
    const batches = partition([...units.values()]);
    const plan = { locale, file, existing, glossary, parsed, translated, failures };
    plans.push(plan);
    for (const batch of batches) jobs.push({ plan, batch });
    console.log(`${locale}: ${uniqueKeys.length} keys, ${units.size} new text units, ${batches.length} batches`);
}

let index = 0;
let completed = 0;
async function worker() {
    while (index < jobs.length) {
        const { plan, batch } = jobs[index++];
        await translateBatch(plan.locale, batch, plan.translated, plan.failures);
        completed++;
        if (completed % 25 === 0 || completed === jobs.length) console.log(`已完成 ${completed}/${jobs.length} 个批次`);
    }
}
await Promise.all(Array.from({ length: Math.min(12, jobs.length) }, worker));

let failureCount = 0;
for (const plan of plans) {
    const result = {};
    for (const key of uniqueKeys) {
        if (plan.glossary.has(key)) result[key] = plan.glossary.get(key);
        else if (Object.hasOwn(plan.existing, key)) result[key] = plan.existing[key];
        else {
            result[key] = plan.parsed.get(key).map(part => {
                if (Object.hasOwn(part, 'fixed')) return part.fixed;
                const text = plan.translated.get(part.text);
                if (text === undefined) return part.text;
                // 属性引号保留在模板中；译文中的引号不得改变属性结构。
                if (part.quote === '"') return text.replace(/"/g, '&quot;');
                if (part.quote === "'") return text.replace(/'/g, '&#39;');
                return text.replace(/"/g, '”');
            }).join('');
        }
    }
    failureCount += plan.failures.length;
    // 保护标记校验失败的项留出重试清单，避免将未翻译的回退误当成完成项。
    if (plan.failures.length) {
        const failed = new Set(plan.failures.map(item => item.source));
        for (const [key, parts] of plan.parsed) if (parts.some(part => failed.has(part.text))) delete result[key];
    }
    await writeFile(plan.file, `export default ${JSON.stringify(result, null, 2)};\n`, 'utf8');
    console.log(`${plan.locale}: ${Object.keys(result).length}/${uniqueKeys.length} keys; ${plan.failures.length} failed`);
    if (plan.failures.length) console.log(JSON.stringify(plan.failures));
}
if (failureCount > 0) process.exitCode = 1;
