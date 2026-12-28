# 계정 변경

- 카카오 연결과 파일럿 초대는 기존 계정과 일정 ID를 유지한다. 제공자 프로필의 이메일·닉네임으로 계정을 판정하지 않는다.
- 로그아웃·계정 삭제가 서버 세션과 기억된 기기에 미치는 영향을 확인한다. 계정 간 일정 조회·수정을 막는 경계는 서버에서 검증한다.
- `KakaoPilotLoginTests`, `PilotAccountTests`, `SchedulerApplicationTests`에서 변경한 경로의 정상과 거절을 함께 확인한다.
