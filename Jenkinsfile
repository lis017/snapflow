pipeline {
    agent { label 'snapflow-staging-windows' }

    options {
        skipDefaultCheckout()
        disableConcurrentBuilds()
        skipStagesAfterUnstable()
        timeout(time: 30, unit: 'MINUTES')
        buildDiscarder(logRotator(numToKeepStr: '20'))
    }

    triggers {
        pollSCM('H/2 * * * *')
    }

    stages {
        stage('Checkout') {
            steps {
                deleteDir()
                script {
                    env.RELEASE_SHA = checkout(scm).GIT_COMMIT
                }
            }
        }

        stage('Verify') {
            steps {
                bat 'node scripts\\verify.mjs'
            }
            post {
                always {
                    junit testResults: 'backend/target/surefire-reports/TEST-*.xml', allowEmptyResults: true
                }
            }
        }

        stage('Build image') {
            steps {
                bat 'docker build --label org.opencontainers.image.revision=%RELEASE_SHA% --tag snapflow-jenkins-staging:%RELEASE_SHA% .'
            }
        }

        stage('Deploy and verify staging') {
            steps {
                withCredentials([string(credentialsId: 'snapflow-staging-db-password', variable: 'STAGING_DB_PASSWORD')]) {
                    bat 'node deploy\\jenkins\\release.mjs %RELEASE_SHA%'
                }
            }
        }
    }
}


